import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { RemoteConnectionParams } from "./dataProvider";
import {
  attachRemoteWithSecret,
  ensureDuckDBExtension,
  runWithGeoCrsFallback,
  type DuckDBExtensionName,
} from "./duckdbExtensions";
import {
  assignZipContainerTableNames,
  buildSqliteImmutableUri,
  buildZipfsMemberUri,
  escapeSqlLiteral,
  findSingleFileFormatSpec,
  isSqliteLockError,
  isUncPath,
  isXlsxFile,
  isZipContainerMemberSupported,
  quoteIdent,
  readerFn,
} from "./duckdbFormats";
import { escapeDuckDbGlobLiteral } from "./folderDataset";
import type { ParsedRemoteDatasetUri } from "./remoteDatasetUri";

export type AttachedSource =
  | { kind: "file"; filePath: string; alias: string; useTempView: boolean }
  | { kind: "xlsx"; filePath: string; alias: string; sheets: string[] }
  | { kind: "zip-container"; filePath: string; alias: string }
  | { kind: "duckdb"; filePath: string; alias: string }
  | { kind: "sqlite"; filePath: string; alias: string }
  | {
      kind: "remote-url";
      parsed: ParsedRemoteDatasetUri;
      alias: string;
      useTempView: boolean;
      isAttachedDb: boolean;
      motherDuckToken?: string;
    }
  | { kind: "mysql" | "postgres"; params: RemoteConnectionParams; alias: string };

export type SqliteAttachMode = "direct" | "immutable" | "snapshot";

export async function attachPrimarySqlite(
  conn: DuckDBConnection,
  filePath: string,
  currentMode: SqliteAttachMode | null,
  alias = "sqlite_db"
): Promise<{ mode: SqliteAttachMode; tempDir: string | null }> {
  const qAlias = quoteIdent(alias);
  const probeSql =
    "SELECT table_name FROM information_schema.tables WHERE table_catalog = current_database() LIMIT 1";
  const skipDirect =
    isUncPath(filePath) ||
    currentMode === "immutable" ||
    currentMode === "snapshot";

  if (!skipDirect) {
    const escaped = escapeSqlLiteral(filePath);
    try {
      await conn.run(
        `ATTACH '${escaped}' AS ${qAlias} (TYPE sqlite, READ_ONLY, BUSY_TIMEOUT 250)`
      );
      await conn.run(`USE ${qAlias}`);
      await conn.runAndReadAll(probeSql);
      return { mode: "direct", tempDir: null };
    } catch (err: unknown) {
      if (!isSqliteLockError(err)) {
        throw err;
      }
      try {
        await conn.run("USE memory");
        await conn.run(`DETACH IF EXISTS ${qAlias}`);
      } catch {
        /* ignore cleanup */
      }
    }
  }

  // Tier 2: retry via UNC-safe read-only immutable SQLite URI
  if (currentMode !== "snapshot") {
    const immutableUri = escapeSqlLiteral(buildSqliteImmutableUri(filePath));
    try {
      await conn.run(
        `ATTACH '${immutableUri}' AS ${qAlias} (TYPE sqlite, READ_ONLY)`
      );
      await conn.run(`USE ${qAlias}`);
      await conn.runAndReadAll(probeSql);
      return { mode: "immutable", tempDir: null };
    } catch {
      try {
        await conn.run("USE memory");
        await conn.run(`DETACH IF EXISTS ${qAlias}`);
      } catch {
        /* ignore cleanup */
      }
    }
  }

  // Tier 3: copy to a local OS temp dir (bypasses cross-FS/9P UNC locks like \\wsl.localhost)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripview-sqlite-"));
  try {
    const baseName = path.basename(filePath) || "database.sqlite";
    const localDb = path.join(tmpDir, baseName);
    fs.copyFileSync(filePath, localDb);
    const walSrc = `${filePath}-wal`;
    if (fs.existsSync(walSrc)) {
      try {
        fs.copyFileSync(walSrc, `${localDb}-wal`);
      } catch {
        /* optional wal copy */
      }
    }
    const escapedLocal = escapeSqlLiteral(localDb);
    await conn.run(
      `ATTACH '${escapedLocal}' AS ${qAlias} (TYPE sqlite, READ_ONLY)`
    );
    await conn.run(`USE ${qAlias}`);
    await conn.runAndReadAll(probeSql);
    return { mode: "snapshot", tempDir: tmpDir };
  } catch (err) {
    try {
      await conn.run("USE memory");
      await conn.run(`DETACH IF EXISTS ${qAlias}`);
    } catch {
      /* ignore cleanup */
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
    throw err;
  }
}

export async function loadXlsxTableOrFallback(
  conn: DuckDBConnection,
  filePath: string,
  tableName: string,
  sheetName?: string,
  useTempTable = false
): Promise<void> {
  const escaped = escapeSqlLiteral(escapeDuckDbGlobLiteral(filePath));
  const sheetClause = sheetName
    ? `, sheet = '${escapeSqlLiteral(sheetName)}'`
    : "";
  const scope = useTempTable ? "TEMP TABLE" : "TABLE";
  try {
    await conn.run(
      `CREATE OR REPLACE ${scope} ${quoteIdent(tableName)} AS SELECT * FROM read_xlsx('${escaped}'${sheetClause}, empty_as_varchar = true)`
    );
  } catch {
    await conn.run(
      `CREATE OR REPLACE ${scope} ${quoteIdent(tableName)} AS SELECT * FROM read_xlsx('${escaped}'${sheetClause}, all_varchar = true)`
    );
  }
}

export async function applyAttachedSource(
  conn: DuckDBConnection,
  src: AttachedSource,
  opts: {
    isRemotePrimary: boolean;
    loadedExtensions: Set<DuckDBExtensionName>;
  }
): Promise<void> {
  switch (src.kind) {
    case "file": {
      const spec = findSingleFileFormatSpec(src.filePath);
      if (spec?.requiredExtension) {
        await ensureDuckDBExtension(
          conn,
          opts.loadedExtensions,
          spec.requiredExtension
        );
      }
      if (isXlsxFile(src.filePath)) {
        await ensureDuckDBExtension(conn, opts.loadedExtensions, "excel");
      }
      const escaped = escapeSqlLiteral(escapeDuckDbGlobLiteral(src.filePath));
      const targetView = src.useTempView
        ? `CREATE OR REPLACE TEMP VIEW ${quoteIdent(src.alias)}`
        : opts.isRemotePrimary
          ? `CREATE OR REPLACE VIEW memory.main.${quoteIdent(src.alias)}`
          : `CREATE OR REPLACE VIEW ${quoteIdent(src.alias)}`;
      const createSql = `${targetView} AS SELECT * FROM ${readerFn(src.filePath)}('${escaped}')`;
      if (spec?.id === "parquet") {
        await runWithGeoCrsFallback(conn, opts.loadedExtensions, () =>
          conn.run(createSql)
        );
      } else {
        await conn.run(createSql);
      }
      break;
    }
    case "xlsx": {
      await ensureDuckDBExtension(conn, opts.loadedExtensions, "excel");
      const qAlias = quoteIdent(src.alias);
      const escaped = escapeSqlLiteral(escapeDuckDbGlobLiteral(src.filePath));
      await conn.run(`ATTACH ':memory:' AS ${qAlias}`);
      let loadedCount = 0;
      let lastErr: unknown;
      for (const sheet of src.sheets) {
        const qView = `${qAlias}.${quoteIdent(sheet)}`;
        const escSheet = escapeSqlLiteral(sheet);
        try {
          try {
            await conn.run(
              `CREATE OR REPLACE VIEW ${qView} AS SELECT * FROM read_xlsx('${escaped}', sheet = '${escSheet}', empty_as_varchar = true)`
            );
          } catch {
            await conn.run(
              `CREATE OR REPLACE VIEW ${qView} AS SELECT * FROM read_xlsx('${escaped}', sheet = '${escSheet}', all_varchar = true)`
            );
          }
          loadedCount++;
        } catch (err: unknown) {
          lastErr = err;
        }
      }
      if (loadedCount === 0) {
        try {
          await conn.run(`DETACH IF EXISTS ${qAlias}`);
        } catch {
          /* ignore cleanup */
        }
        throw lastErr instanceof Error
          ? lastErr
          : new Error(`Failed to load sheets from '${src.filePath}'.`);
      }
      break;
    }
    case "zip-container": {
      await ensureDuckDBExtension(conn, opts.loadedExtensions, "zipfs");
      await conn.run("SET zipfs_split = '!/'");
      const qAlias = quoteIdent(src.alias);
      const escapedArchive = escapeSqlLiteral(src.filePath);
      const contentsReader = await conn.runAndReadAll(
        `SELECT file_name, is_directory, is_encrypted FROM zip_contents('${escapedArchive}')`
      );
      const memberPaths: string[] = [];
      for (const row of contentsReader.getRows()) {
        const fileName = typeof row[0] === "string" ? row[0] : "";
        const isDirectory = Boolean(row[1]);
        const isEncrypted = Boolean(row[2]);
        if (
          !isDirectory &&
          !isEncrypted &&
          isZipContainerMemberSupported(fileName)
        ) {
          memberPaths.push(fileName.replace(/\\/g, "/").replace(/^\/+/, ""));
        }
      }
      const entries = assignZipContainerTableNames(memberPaths);
      await conn.run(`ATTACH ':memory:' AS ${qAlias}`);
      let createdCount = 0;
      let lastErr: unknown;
      for (const { memberPath, tableName } of entries) {
        const zipUri = buildZipfsMemberUri(src.filePath, memberPath);
        const escapedUri = escapeSqlLiteral(zipUri);
        const qView = `${qAlias}.${quoteIdent(tableName)}`;
        try {
          const memberSpec = findSingleFileFormatSpec(memberPath);
          const createSql = `CREATE OR REPLACE VIEW ${qView} AS SELECT * FROM ${readerFn(memberPath)}('${escapedUri}')`;
          if (memberSpec?.id === "parquet") {
            await runWithGeoCrsFallback(conn, opts.loadedExtensions, () =>
              conn.run(createSql)
            );
          } else {
            await conn.run(createSql);
          }
          createdCount++;
        } catch (err: unknown) {
          lastErr = err;
        }
      }
      if (createdCount === 0) {
        try {
          await conn.run(`DETACH IF EXISTS ${qAlias}`);
        } catch {
          /* ignore cleanup */
        }
        throw lastErr instanceof Error
          ? lastErr
          : new Error(
              `No readable Parquet or tabular entries found in '${src.filePath}'.`
            );
      }
      break;
    }
    case "duckdb": {
      const escaped = escapeSqlLiteral(src.filePath);
      await conn.run(
        `ATTACH '${escaped}' AS ${quoteIdent(src.alias)} (READ_ONLY)`
      );
      break;
    }
    case "sqlite": {
      await ensureDuckDBExtension(conn, opts.loadedExtensions, "sqlite");
      const qAlias = quoteIdent(src.alias);
      if (!isUncPath(src.filePath)) {
        try {
          await conn.run(
            `ATTACH '${escapeSqlLiteral(src.filePath)}' AS ${qAlias} (TYPE sqlite, READ_ONLY, BUSY_TIMEOUT 250)`
          );
          return;
        } catch (err: unknown) {
          if (!isSqliteLockError(err)) {
            throw err;
          }
          try {
            await conn.run(`DETACH IF EXISTS ${qAlias}`);
          } catch {
            /* ignore cleanup */
          }
        }
      }
      const immutableUri = escapeSqlLiteral(
        buildSqliteImmutableUri(src.filePath)
      );
      await conn.run(
        `ATTACH '${immutableUri}' AS ${qAlias} (TYPE sqlite, READ_ONLY)`
      );
      break;
    }
    case "remote-url": {
      if (src.parsed.isMotherDuck) {
        await ensureDuckDBExtension(conn, opts.loadedExtensions, "motherduck");
        const token = src.motherDuckToken || process.env.MOTHERDUCK_TOKEN;
        if (token) {
          await conn.run(
            `SET motherduck_token = '${escapeSqlLiteral(token)}'`
          );
        }
        await conn.run(
          `ATTACH '${escapeSqlLiteral(src.parsed.normalizedUri)}' AS ${quoteIdent(src.alias)} (READ_ONLY)`
        );
        break;
      }

      await ensureDuckDBExtension(conn, opts.loadedExtensions, "httpfs");
      if (
        (src.parsed.scheme === "s3" || src.parsed.scheme === "s3a") &&
        (process.env.AWS_ACCESS_KEY_ID ||
          process.env.AWS_PROFILE ||
          process.env.AWS_SESSION_TOKEN)
      ) {
        try {
          await conn.run(
            `CREATE OR REPLACE TEMP SECRET __dripview_s3 (TYPE s3, PROVIDER credential_chain)`
          );
        } catch {
          // Non-fatal so public S3 buckets continue working cleanly.
        }
      }

      if (src.isAttachedDb) {
        await conn.run(
          `ATTACH '${escapeSqlLiteral(src.parsed.normalizedUri)}' AS ${quoteIdent(src.alias)} (READ_ONLY)`
        );
        break;
      }

      const spec = findSingleFileFormatSpec(src.parsed.fileName);
      if (spec?.requiredExtension) {
        await ensureDuckDBExtension(
          conn,
          opts.loadedExtensions,
          spec.requiredExtension
        );
      }
      const escaped = escapeSqlLiteral(src.parsed.normalizedUri);
      const fnName = spec ? spec.readerFn : "read_parquet";
      const targetView = src.useTempView
        ? `CREATE OR REPLACE TEMP VIEW ${quoteIdent(src.alias)}`
        : opts.isRemotePrimary
          ? `CREATE OR REPLACE VIEW memory.main.${quoteIdent(src.alias)}`
          : `CREATE OR REPLACE VIEW ${quoteIdent(src.alias)}`;
      const createSql = `${targetView} AS SELECT * FROM ${fnName}('${escaped}')`;
      if (!spec || spec.id === "parquet") {
        await runWithGeoCrsFallback(conn, opts.loadedExtensions, () =>
          conn.run(createSql)
        );
      } else {
        await conn.run(createSql);
      }
      break;
    }
    case "mysql":
    case "postgres": {
      const secretPrefix =
        src.kind === "postgres" ? "__dripview_pg_" : "__dripview_mysql_";
      await attachRemoteWithSecret(
        conn,
        src.params,
        src.alias,
        `${secretPrefix}${src.alias}`,
        opts.loadedExtensions
      );
      break;
    }
  }
}
