import type { DuckDBConnection } from "@duckdb/node-api";
import type { RemoteConnectionParams } from "./dataProvider";
import type { AttachedSource } from "./duckdbAttach";
import { DIFF_CACHE_TABLE_PREFIX, escapeSqlLiteral } from "./duckdbFormats";
import type { SchemaColumn, SchemaTable } from "./shared/types";

export interface TableCatalogEntry {
  catalog?: string;
  schema: string;
  table: string;
}

export interface RowCountCacheEntry {
  count: number;
  estimated: boolean;
}

export interface SchemaQueryContext {
  tableCatalog: Map<string, TableCatalogEntry>;
  tableRowCountCache: Map<string, RowCountCacheEntry>;
  quoteTableRef: (table: string) => string;
}

async function countTableExact(
  conn: DuckDBConnection,
  ctx: SchemaQueryContext,
  displayName: string
): Promise<number> {
  try {
    const countReader = await conn.runAndReadAll(
      `SELECT COUNT(*)::BIGINT FROM ${ctx.quoteTableRef(displayName)}`
    );
    const rowCount = Number(countReader.getRows()[0][0]);
    ctx.tableRowCountCache.set(displayName, {
      count: rowCount,
      estimated: false,
    });
    return rowCount;
  } catch {
    return -1;
  }
}

export async function fetchDuckDbTableEstimates(
  conn: DuckDBConnection
): Promise<{
  currentDb: string;
  estimates: Map<string, number>;
}> {
  const estimates = new Map<string, number>();
  let currentDb = "memory";
  try {
    const dbReader = await conn.runAndReadAll("SELECT current_database()");
    const dbVal = dbReader.getRows()[0]?.[0];
    if (typeof dbVal === "string" && dbVal) {
      currentDb = dbVal;
    }
    const estReader = await conn.runAndReadAll(
      "SELECT database_name, schema_name, table_name, estimated_size FROM duckdb_tables()"
    );
    for (const row of estReader.getRows()) {
      const db = String(row[0] ?? "");
      const schema = String(row[1] ?? "");
      const tbl = String(row[2] ?? "");
      const size = Number(row[3] ?? 0);
      if (db && schema && tbl && Number.isFinite(size)) {
        estimates.set(`${db}\0${schema}\0${tbl}`, size);
      }
    }
  } catch {
    // Ignore if catalog introspection is unavailable
  }
  return { currentDb, estimates };
}

export async function queryPrimarySchemaTables(
  conn: DuckDBConnection,
  lazyCounts: boolean,
  ctx: SchemaQueryContext,
  estLookup?: { currentDb: string; estimates: Map<string, number> },
  opts?: { useTempCatalog?: boolean; excludeTempNames?: ReadonlySet<string> }
): Promise<SchemaTable[]> {
  const colReader = opts?.useTempCatalog
    ? await conn.runAndReadAll(`
      SELECT table_schema, table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_catalog = 'temp'
        AND table_schema = 'main'
      ORDER BY table_name, ordinal_position
    `)
    : await conn.runAndReadAll(`
      SELECT table_schema, table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_catalog = current_database()
        AND table_schema NOT IN ('information_schema', 'pg_catalog')
      ORDER BY CASE WHEN table_schema = 'main' THEN 0 ELSE 1 END,
               table_schema,
               table_name,
               ordinal_position
    `);
  const colRows = colReader.getRows();

  const tableMap = new Map<
    string,
    { schema: string; tableName: string; columns: SchemaColumn[] }
  >();
  for (const row of colRows) {
    const tableSchema = row[0] as string;
    const tableName = row[1] as string;
    if (tableName.startsWith(DIFF_CACHE_TABLE_PREFIX)) {
      continue;
    }
    if (opts?.useTempCatalog && opts.excludeTempNames?.has(tableName)) {
      continue;
    }
    const colName = row[2] as string;
    const colType = row[3] as string;
    const displayName =
      tableSchema === "main" ? tableName : `${tableSchema}.${tableName}`;
    if (!tableMap.has(displayName)) {
      tableMap.set(displayName, {
        schema: tableSchema,
        tableName,
        columns: [],
      });
      ctx.tableCatalog.set(displayName, {
        schema: tableSchema,
        table: tableName,
      });
    }
    tableMap.get(displayName)!.columns.push({ name: colName, type: colType });
  }

  const duckDbInfo = lazyCounts
    ? estLookup ?? (await fetchDuckDbTableEstimates(conn))
    : undefined;

  const tables: SchemaTable[] = [];
  for (const [displayName, info] of tableMap) {
    let rowCount = -1;
    let rowCountEstimated: boolean | undefined;
    const cached = ctx.tableRowCountCache.get(displayName);
    if (cached) {
      rowCount = cached.count;
      if (cached.estimated) rowCountEstimated = true;
    } else if (duckDbInfo) {
      const est = duckDbInfo.estimates.get(
        `${duckDbInfo.currentDb}\0${info.schema}\0${info.tableName}`
      );
      if (est !== undefined) {
        rowCount = est;
        rowCountEstimated = true;
      }
    } else {
      rowCount = await countTableExact(conn, ctx, displayName);
    }
    tables.push({
      name: displayName,
      schema: info.schema,
      tableName: info.tableName,
      rowCount,
      ...(rowCountEstimated ? { rowCountEstimated: true } : {}),
      columns: info.columns,
    });
  }

  return tables;
}

export async function queryRemoteSchemaTables(
  conn: DuckDBConnection,
  remoteMeta: Pick<RemoteConnectionParams, "dialect" | "database">,
  ctx: SchemaQueryContext
): Promise<SchemaTable[]> {
  const isPg = remoteMeta.dialect === "postgres";
  const schemaClause = isPg
    ? `table_schema NOT IN ('information_schema', 'pg_catalog')`
    : `table_schema = '${escapeSqlLiteral(remoteMeta.database)}'`;
  const colReader = await conn.runAndReadAll(`
    SELECT table_catalog, table_schema, table_name, column_name, data_type
    FROM information_schema.columns
    WHERE (table_catalog = current_database() AND ${schemaClause})
       OR (table_catalog = 'memory' AND table_schema = 'main')
    ORDER BY CASE WHEN table_schema IN ('public', 'main') THEN 0 ELSE 1 END,
             table_schema,
             table_name,
             ordinal_position
  `);
  const tableMap = new Map<
    string,
    {
      catalog?: string;
      schema: string;
      tableName: string;
      columns: SchemaColumn[];
    }
  >();
  for (const row of colReader.getRows()) {
    const tableCatalog = row[0] as string;
    const tableSchema = row[1] as string;
    const tableName = row[2] as string;
    const colName = row[3] as string;
    const colType = row[4] as string;
    const isMemory = tableCatalog === "memory";
    const displayName =
      isMemory || !isPg || tableSchema === "public" || tableSchema === "main"
        ? tableName
        : `${tableSchema}.${tableName}`;
    if (!tableMap.has(displayName)) {
      tableMap.set(displayName, {
        catalog: isMemory ? "memory" : undefined,
        schema: tableSchema,
        tableName,
        columns: [],
      });
      ctx.tableCatalog.set(
        displayName,
        isMemory
          ? { catalog: "memory", schema: "main", table: tableName }
          : { schema: isPg ? tableSchema : "main", table: tableName }
      );
    }
    tableMap.get(displayName)!.columns.push({ name: colName, type: colType });
  }
  const tables: SchemaTable[] = [];
  for (const [name, info] of tableMap) {
    const cached = ctx.tableRowCountCache.get(name);
    const isMemory = info.catalog === "memory";
    tables.push({
      name,
      catalog: info.catalog,
      schema: info.schema,
      tableName: info.tableName,
      rowCount: cached ? cached.count : -1,
      rowCountEstimated: cached ? cached.estimated : !isMemory,
      columns: info.columns,
    });
  }
  return tables;
}

export async function queryAttachedSchemaTables(
  conn: DuckDBConnection,
  attachedSources: readonly AttachedSource[],
  lazyCounts: boolean,
  ctx: SchemaQueryContext,
  estLookup?: { currentDb: string; estimates: Map<string, number> }
): Promise<SchemaTable[]> {
  const tables: SchemaTable[] = [];
  const duckDbInfo = lazyCounts
    ? estLookup ?? (await fetchDuckDbTableEstimates(conn))
    : undefined;

  const tempAttachNames = new Set(
    attachedSources
      .filter(
        (s) =>
          (s.kind === "file" && s.useTempView) ||
          (s.kind === "remote-url" && !s.isAttachedDb && s.useTempView)
      )
      .map((s) => s.alias)
  );
  const remoteTempNames = new Set(
    attachedSources
      .filter(
        (s) => s.kind === "remote-url" && !s.isAttachedDb && s.useTempView
      )
      .map((s) => s.alias)
  );
  if (tempAttachNames.size > 0) {
    const tempReader = await conn.runAndReadAll(`
      SELECT table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_catalog = 'temp'
        AND table_schema = 'main'
      ORDER BY table_name, ordinal_position
    `);
    const tempMap = new Map<string, SchemaColumn[]>();
    for (const row of tempReader.getRows()) {
      const tableName = row[0] as string;
      if (!tempAttachNames.has(tableName)) {
        continue;
      }
      const colName = row[1] as string;
      const colType = row[2] as string;
      if (!tempMap.has(tableName)) {
        tempMap.set(tableName, []);
      }
      tempMap.get(tableName)!.push({ name: colName, type: colType });
    }
    for (const [tableName, columns] of tempMap) {
      ctx.tableCatalog.set(tableName, {
        catalog: "temp",
        schema: "main",
        table: tableName,
      });
      let rowCount = -1;
      let rowCountEstimated: boolean | undefined;
      const cached = ctx.tableRowCountCache.get(tableName);
      if (cached) {
        rowCount = cached.count;
        if (cached.estimated) rowCountEstimated = true;
      } else if (!lazyCounts && !remoteTempNames.has(tableName)) {
        rowCount = await countTableExact(conn, ctx, tableName);
      }
      tables.push({
        name: tableName,
        catalog: "temp",
        schema: "main",
        tableName,
        rowCount,
        ...(rowCountEstimated ? { rowCountEstimated: true } : {}),
        columns,
      });
    }
  }

  for (const src of attachedSources) {
    if (
      src.kind === "file" ||
      (src.kind === "remote-url" && !src.isAttachedDb)
    ) {
      continue;
    }
    const isRemote =
      src.kind === "mysql" ||
      src.kind === "postgres" ||
      src.kind === "remote-url";
    const schemaFilter =
      src.kind === "mysql"
        ? `table_schema = '${escapeSqlLiteral(src.params.database)}'`
        : `table_schema NOT IN ('information_schema', 'pg_catalog')`;
    const colReader = await conn.runAndReadAll(`
      SELECT table_schema, table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_catalog = '${escapeSqlLiteral(src.alias)}'
        AND ${schemaFilter}
      ORDER BY CASE WHEN table_schema IN ('main', 'public') THEN 0 ELSE 1 END,
               table_schema,
               table_name,
               ordinal_position
    `);
    const colMap = new Map<
      string,
      { schema: string; tableName: string; columns: SchemaColumn[] }
    >();
    for (const row of colReader.getRows()) {
      const tableSchema = row[0] as string;
      const tableName = row[1] as string;
      const colName = row[2] as string;
      const colType = row[3] as string;
      const displayName =
        src.kind === "mysql" ||
        tableSchema === "main" ||
        (src.kind === "postgres" && tableSchema === "public")
          ? `${src.alias}.${tableName}`
          : `${src.alias}.${tableSchema}.${tableName}`;
      if (!colMap.has(displayName)) {
        colMap.set(displayName, {
          schema: tableSchema,
          tableName,
          columns: [],
        });
        ctx.tableCatalog.set(displayName, {
          catalog: src.alias,
          schema: tableSchema,
          table: tableName,
        });
      }
      colMap.get(displayName)!.columns.push({ name: colName, type: colType });
    }
    for (const [displayName, info] of colMap) {
      let rowCount = -1;
      let rowCountEstimated: boolean | undefined;
      const cached = ctx.tableRowCountCache.get(displayName);
      if (cached) {
        rowCount = cached.count;
        if (cached.estimated) rowCountEstimated = true;
      } else if (isRemote) {
        rowCountEstimated = true;
      } else if (duckDbInfo) {
        const est = duckDbInfo.estimates.get(
          `${src.alias}\0${info.schema}\0${info.tableName}`
        );
        if (est !== undefined) {
          rowCount = est;
          rowCountEstimated = true;
        } else if (colMap.size === 1) {
          rowCount = await countTableExact(conn, ctx, displayName);
        }
      } else {
        rowCount = await countTableExact(conn, ctx, displayName);
      }
      tables.push({
        name: displayName,
        catalog: src.alias,
        schema: info.schema,
        tableName: info.tableName,
        rowCount,
        ...(rowCountEstimated ? { rowCountEstimated: true } : {}),
        columns: info.columns,
      });
    }
  }

  return tables;
}
