import type { DuckDBConnection } from "@duckdb/node-api";
import type { RemoteConnectionParams } from "./dataProvider";
import { escapeSqlLiteral, quoteIdent } from "./duckdbFormats";

export type DuckDBExtensionName =
  | "nanoarrow"
  | "vortex"
  | "sqlite"
  | "excel"
  | "zipfs"
  | "mysql"
  | "postgres";

const EXTENSION_SPECS: Record<
  DuckDBExtensionName,
  { installSql: string; errorPrefix: string }
> = {
  nanoarrow: {
    installSql: "INSTALL nanoarrow FROM community",
    errorPrefix:
      "Failed to load DuckDB 'nanoarrow' extension for Arrow/Feather files (first open requires internet access to download it)",
  },
  vortex: {
    installSql: "INSTALL vortex",
    errorPrefix:
      "Failed to load DuckDB 'vortex' extension for Vortex (.vortex) files (first open requires internet access to download it; prebuilt binaries are available on Linux, Apple Silicon macOS, and Windows x64)",
  },
  sqlite: {
    installSql: "INSTALL sqlite",
    errorPrefix:
      "Failed to load DuckDB 'sqlite' extension for SQLite files (first open requires internet access to download it)",
  },
  excel: {
    installSql: "INSTALL excel",
    errorPrefix:
      "Failed to load DuckDB 'excel' extension for XLSX files (first open requires internet access to download it)",
  },
  zipfs: {
    installSql: "INSTALL zipfs FROM community",
    errorPrefix:
      "Failed to load DuckDB 'zipfs' extension for .mzpeak container files (first open requires internet access to download it)",
  },
  mysql: {
    installSql: "INSTALL mysql",
    errorPrefix:
      "Failed to load DuckDB 'mysql' extension (first open requires internet access to download it)",
  },
  postgres: {
    installSql: "INSTALL postgres",
    errorPrefix:
      "Failed to load DuckDB 'postgres' extension (first open requires internet access to download it)",
  },
};

export async function ensureDuckDBExtension(
  conn: DuckDBConnection,
  loaded: Set<DuckDBExtensionName>,
  ext: DuckDBExtensionName
): Promise<void> {
  if (loaded.has(ext)) return;
  const spec = EXTENSION_SPECS[ext];
  try {
    await conn.run(`LOAD ${ext}`);
    loaded.add(ext);
    return;
  } catch {
    // Not yet installed locally — try installing from DuckDB extensions.
  }
  try {
    await conn.run(spec.installSql);
    await conn.run(`LOAD ${ext}`);
    loaded.add(ext);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${spec.errorPrefix}: ${detail}`);
  }
}

export async function attachRemoteWithSecret(
  conn: DuckDBConnection,
  params: RemoteConnectionParams,
  alias: string,
  secretName: string,
  loaded: Set<DuckDBExtensionName>
): Promise<void> {
  const isPg = params.dialect === "postgres";
  const extName: DuckDBExtensionName = isPg ? "postgres" : "mysql";
  const dbType = isPg ? "POSTGRES" : "MYSQL";
  await ensureDuckDBExtension(conn, loaded, extName);

  const qSecret = quoteIdent(secretName);
  const qAlias = quoteIdent(alias);
  await conn.run(`
    CREATE OR REPLACE SECRET ${qSecret} (
      TYPE ${dbType},
      HOST '${escapeSqlLiteral(params.host)}',
      PORT ${Math.floor(params.port)},
      DATABASE '${escapeSqlLiteral(params.database)}',
      USER '${escapeSqlLiteral(params.user)}',
      PASSWORD '${escapeSqlLiteral(params.password)}'
    )
  `);
  await conn.run(
    `ATTACH '' AS ${qAlias} (TYPE ${dbType}, SECRET ${qSecret}, READ_ONLY)`
  );
}
