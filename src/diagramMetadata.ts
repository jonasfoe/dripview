import { escapeSqlLiteral } from "./duckdbFormatSpecs";
import {
  inferSchemaRelations,
  parseDuckDbForeignKeyText,
  parseSqliteTableDdl,
  type DiagramColumnMeta,
  type DiagramRelation,
  type DiagramSchemaData,
  type DiagramTableNode,
  type SchemaInfo,
} from "./shared/types";

export interface DiagramSqlQueryResult {
  columns: { name: string }[];
  rows: unknown[][];
}

export type DiagramSqlRunner = (sql: string) => Promise<DiagramSqlQueryResult>;

export interface SqliteDiagramSource {
  catalog: string;
  filePath: string;
}

export interface RemoteAttachedDiagramSource {
  catalog: string;
  dialect: "postgres" | "mysql";
}

const utf8Decoder = new TextDecoder("utf-8");

function asNonEmptyString(val: unknown): string | undefined {
  let str: string | undefined;
  if (typeof val === "string") {
    str = val;
  } else if (val instanceof Uint8Array) {
    str = utf8Decoder.decode(val);
  } else if (
    typeof val === "object" &&
    val !== null &&
    "bytes" in val &&
    (val as { bytes: unknown }).bytes instanceof Uint8Array
  ) {
    str = utf8Decoder.decode((val as { bytes: Uint8Array }).bytes);
  }
  if (str === undefined) return undefined;
  const trimmed = str.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asBoolean(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  const str = asNonEmptyString(val);
  if (str !== undefined) {
    const lower = str.toLowerCase();
    if (lower === "true" || lower === "yes" || lower === "t" || lower === "1") {
      return true;
    }
    if (lower === "false" || lower === "no" || lower === "f" || lower === "0") {
      return false;
    }
  }
  return undefined;
}

export function normalizeStringList(raw: unknown): string[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (item == null ? "" : String(item).trim()))
      .filter((item) => item.length > 0);
  }
  if (typeof raw === "object") {
    const obj = raw as { items?: unknown; toArray?: () => unknown[] };
    if (Array.isArray(obj.items)) {
      return normalizeStringList(obj.items);
    }
    if (typeof obj.toArray === "function") {
      try {
        return normalizeStringList(obj.toArray());
      } catch {
        // fall through
      }
    }
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    // Handle Postgres `{a,b}` or DuckDB `[a, b]` stringified arrays
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
    ) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      const out: string[] = [];
      let cur = "";
      let quote: string | null = null;
      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
          if (ch === "\\" && i + 1 < inner.length) {
            cur += inner[++i];
          } else if (ch === quote) {
            if (inner[i + 1] === quote) {
              cur += quote;
              i++;
            } else {
              quote = null;
            }
          } else {
            cur += ch;
          }
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ",") {
          const item = cur.trim();
          if (item) out.push(item);
          cur = "";
        } else {
          cur += ch;
        }
      }
      const tail = cur.trim();
      if (tail) out.push(tail);
      return out;
    }
    return [trimmed];
  }
  return [];
}

function buildNodesFromSchema(schema: SchemaInfo): {
  tables: DiagramTableNode[];
  nodeByName: Map<string, DiagramTableNode>;
  colLookup: Map<string, Map<string, DiagramColumnMeta>>;
  resolveTableName: (
    catalog: string | undefined,
    schemaName: string | undefined,
    tableName: string
  ) => string | undefined;
} {
  const tables: DiagramTableNode[] = [];
  const nodeByName = new Map<string, DiagramTableNode>();
  const colLookup = new Map<string, Map<string, DiagramColumnMeta>>();

  const exactLookup = new Map<string, string>();
  const catalogTableLookup = new Map<string, string[]>();
  const catalogTableLowerLookup = new Map<string, string[]>();
  const schemaTableLookup = new Map<string, string[]>();
  const bareTableLookup = new Map<string, string[]>();
  const schemaTableLowerLookup = new Map<string, string[]>();
  const bareTableLowerLookup = new Map<string, string[]>();

  for (const t of schema.tables) {
    const tblName = t.tableName ?? t.name;
    const cols: DiagramColumnMeta[] = t.columns.map((c) => ({
      name: c.name,
      type: c.type,
    }));
    const node: DiagramTableNode = {
      id: t.name,
      name: t.name,
      ...(t.catalog !== undefined ? { catalog: t.catalog } : {}),
      ...(t.schema !== undefined ? { schema: t.schema } : {}),
      tableName: tblName,
      rowCount: t.rowCount,
      ...(t.rowCountEstimated ? { rowCountEstimated: true } : {}),
      columns: cols,
    };
    tables.push(node);
    nodeByName.set(t.name, node);

    const cmap = new Map<string, DiagramColumnMeta>();
    for (const col of cols) {
      cmap.set(col.name, col);
      cmap.set(col.name.toLowerCase(), col);
    }
    colLookup.set(t.name, cmap);

    const cat = t.catalog ?? "";
    const sch = t.schema ?? "main";
    exactLookup.set(`${cat}\0${sch}\0${tblName}`, t.name);
    exactLookup.set(`${cat}\0${sch}\0${tblName}`.toLowerCase(), t.name);

    if (t.catalog !== undefined) {
      const ctKey = `${t.catalog}\0${tblName}`;
      const ctList = catalogTableLookup.get(ctKey) ?? [];
      ctList.push(t.name);
      catalogTableLookup.set(ctKey, ctList);

      const ctLowerKey = ctKey.toLowerCase();
      const ctLowerList = catalogTableLowerLookup.get(ctLowerKey) ?? [];
      ctLowerList.push(t.name);
      catalogTableLowerLookup.set(ctLowerKey, ctLowerList);
    }

    const stKey = `${sch}\0${tblName}`;
    const stList = schemaTableLookup.get(stKey) ?? [];
    stList.push(t.name);
    schemaTableLookup.set(stKey, stList);

    const stLowerKey = stKey.toLowerCase();
    const stLowerList = schemaTableLowerLookup.get(stLowerKey) ?? [];
    stLowerList.push(t.name);
    schemaTableLowerLookup.set(stLowerKey, stLowerList);

    const bList = bareTableLookup.get(tblName) ?? [];
    bList.push(t.name);
    bareTableLookup.set(tblName, bList);

    const bLowerKey = tblName.toLowerCase();
    const bLowerList = bareTableLowerLookup.get(bLowerKey) ?? [];
    bLowerList.push(t.name);
    bareTableLowerLookup.set(bLowerKey, bLowerList);
  }

  const resolveTableName = (
    catalog: string | undefined,
    schemaName: string | undefined,
    tableName: string
  ): string | undefined => {
    const sch = schemaName ?? "main";
    if (catalog !== undefined) {
      const exact = exactLookup.get(`${catalog}\0${sch}\0${tableName}`);
      if (exact) return exact;
      const exactLower = exactLookup.get(
        `${catalog}\0${sch}\0${tableName}`.toLowerCase()
      );
      if (exactLower) return exactLower;
      if (schemaName === undefined) {
        const ctMatches = catalogTableLookup.get(`${catalog}\0${tableName}`);
        if (ctMatches && ctMatches.length === 1) return ctMatches[0];
        const ctLowerMatches = catalogTableLowerLookup.get(
          `${catalog}\0${tableName}`.toLowerCase()
        );
        if (ctLowerMatches && ctLowerMatches.length === 1) {
          return ctLowerMatches[0];
        }
      }
      return undefined;
    }
    const emptyExact = exactLookup.get(`\0${sch}\0${tableName}`);
    if (emptyExact) return emptyExact;
    const emptyExactLower = exactLookup.get(
      `\0${sch}\0${tableName}`.toLowerCase()
    );
    if (emptyExactLower) return emptyExactLower;

    const stMatches = schemaTableLookup.get(`${sch}\0${tableName}`);
    if (stMatches && stMatches.length === 1) return stMatches[0];
    const stLowerMatches = schemaTableLowerLookup.get(
      `${sch}\0${tableName}`.toLowerCase()
    );
    if (stLowerMatches && stLowerMatches.length === 1) return stLowerMatches[0];

    const bareMatches = bareTableLookup.get(tableName);
    if (bareMatches && bareMatches.length === 1) return bareMatches[0];
    const bareLowerMatches = bareTableLowerLookup.get(tableName.toLowerCase());
    if (bareLowerMatches && bareLowerMatches.length === 1) {
      return bareLowerMatches[0];
    }

    return undefined;
  };

  return { tables, nodeByName, colLookup, resolveTableName };
}

function getColumnMeta(
  colLookup: Map<string, Map<string, DiagramColumnMeta>>,
  tableName: string,
  colName: string
): DiagramColumnMeta | undefined {
  const cmap = colLookup.get(tableName);
  if (!cmap) return undefined;
  return cmap.get(colName) ?? cmap.get(colName.toLowerCase());
}

function resolveColumnName(
  colLookup: Map<string, Map<string, DiagramColumnMeta>>,
  tableName: string,
  colName: string
): string {
  return getColumnMeta(colLookup, tableName, colName)?.name ?? colName;
}

function finalizeRelationsAndFlags(
  tables: DiagramTableNode[],
  colLookup: Map<string, Map<string, DiagramColumnMeta>>,
  explicit: DiagramRelation[]
): DiagramSchemaData {
  // Deduplicate explicit relations and mark FK flags
  const seen = new Set<string>();
  const dedupedExplicit: DiagramRelation[] = [];
  for (const rel of explicit) {
    const key = `${rel.fromTable}\0${rel.fromColumns.join(",")}\0${rel.toTable}\0${rel.toColumns.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const fromCols = rel.fromColumns.map((c) => getColumnMeta(colLookup, rel.fromTable, c));
    const allKeyOrUnique =
      fromCols.length > 0 &&
      fromCols.every((c) => Boolean(c && (c.isPrimaryKey || c.isUnique)));
    for (const c of fromCols) {
      if (c) c.isForeignKey = true;
    }

    dedupedExplicit.push({
      ...rel,
      cardinality: allKeyOrUnique ? "one-to-one" : "many-to-one",
    });
  }

  const inferred = inferSchemaRelations(tables, dedupedExplicit);
  return {
    tables,
    relations: [...dedupedExplicit, ...inferred],
    hasExplicitForeignKeys: dedupedExplicit.length > 0,
    inferredCount: inferred.length,
  };
}

function colIndexMap(res: DiagramSqlQueryResult): Map<string, number> {
  const m = new Map<string, number>();
  res.columns.forEach((c, idx) => {
    m.set(c.name.toLowerCase(), idx);
  });
  return m;
}

export async function extractDuckDbDiagramMetadata(
  schema: SchemaInfo,
  runSql: DiagramSqlRunner,
  opts?: {
    sqliteSources?: readonly SqliteDiagramSource[];
    remoteAttachedSources?: readonly RemoteAttachedDiagramSource[];
  }
): Promise<DiagramSchemaData> {
  const { tables, nodeByName, colLookup, resolveTableName } =
    buildNodesFromSchema(schema);
  if (tables.length === 0) {
    return {
      tables: [],
      relations: [],
      hasExplicitForeignKeys: false,
      inferredCount: 0,
    };
  }

  let currentDb = "memory";
  try {
    const dbRes = await runSql("SELECT current_database()");
    const dbVal = asNonEmptyString(dbRes.rows[0]?.[0]);
    if (dbVal) currentDb = dbVal;
  } catch {
    // keep default
  }

  const matchNode = (
    dbName: string | undefined,
    schemaName: string | undefined,
    tableName: string
  ): string | undefined => {
    const mappedDb = dbName === currentDb ? undefined : dbName;
    return (
      resolveTableName(mappedDb, schemaName, tableName) ??
      resolveTableName(dbName, schemaName, tableName)
    );
  };

  // 1. Table kinds & SQL comments
  try {
    const res = await runSql(
      "SELECT database_name, schema_name, table_name, comment FROM duckdb_tables()"
    );
    for (const row of res.rows) {
      const db = asNonEmptyString(row[0]);
      const sch = asNonEmptyString(row[1]);
      const tbl = asNonEmptyString(row[2]);
      const comment = asNonEmptyString(row[3]);
      if (!tbl) continue;
      const target = matchNode(db, sch, tbl);
      if (!target) continue;
      const node = nodeByName.get(target);
      if (!node) continue;
      node.kind = "table";
      if (comment) node.comment = comment;
    }
  } catch {
    // Older DuckDB or restricted catalog
  }

  try {
    const res = await runSql(
      "SELECT database_name, schema_name, view_name, comment FROM duckdb_views() WHERE NOT internal"
    );
    for (const row of res.rows) {
      const db = asNonEmptyString(row[0]);
      const sch = asNonEmptyString(row[1]);
      const tbl = asNonEmptyString(row[2]);
      const comment = asNonEmptyString(row[3]);
      if (!tbl) continue;
      const target = matchNode(db, sch, tbl);
      if (!target) continue;
      const node = nodeByName.get(target);
      if (!node) continue;
      node.kind = "view";
      if (comment) node.comment = comment;
    }
  } catch {
    // Ignore if duckdb_views() lacks comment/internal columns
  }

  // 2. Column nullability & SQL comments
  try {
    const res = await runSql(
      "SELECT database_name, schema_name, table_name, column_name, is_nullable, comment FROM duckdb_columns() WHERE NOT internal"
    );
    for (const row of res.rows) {
      const db = asNonEmptyString(row[0]);
      const sch = asNonEmptyString(row[1]);
      const tbl = asNonEmptyString(row[2]);
      const col = asNonEmptyString(row[3]);
      const nullable = asBoolean(row[4]);
      const comment = asNonEmptyString(row[5]);
      if (!tbl || !col) continue;
      const target = matchNode(db, sch, tbl);
      if (!target) continue;
      const meta = getColumnMeta(colLookup, target, col);
      if (!meta) continue;
      if (nullable !== undefined) meta.nullable = nullable;
      if (comment) meta.comment = comment;
    }
  } catch {
    // Fallback without comment column if unavailable
    try {
      const res = await runSql(
        "SELECT database_name, schema_name, table_name, column_name, is_nullable FROM duckdb_columns() WHERE NOT internal"
      );
      for (const row of res.rows) {
        const db = asNonEmptyString(row[0]);
        const sch = asNonEmptyString(row[1]);
        const tbl = asNonEmptyString(row[2]);
        const col = asNonEmptyString(row[3]);
        const nullable = asBoolean(row[4]);
        if (!tbl || !col) continue;
        const target = matchNode(db, sch, tbl);
        if (!target) continue;
        const meta = getColumnMeta(colLookup, target, col);
        if (meta && nullable !== undefined) meta.nullable = nullable;
      }
    } catch {
      // Ignore
    }
  }

  // 3. Constraints (PK, UNIQUE, NOT NULL, FOREIGN KEY)
  const explicitRelations: DiagramRelation[] = [];
  let fkSeq = 1;

  let constraintRes: DiagramSqlQueryResult | null = null;
  try {
    constraintRes = await runSql(
      "SELECT database_name, schema_name, table_name, constraint_type, constraint_text, constraint_column_names, constraint_name, referenced_table, referenced_column_names FROM duckdb_constraints()"
    );
  } catch {
    try {
      constraintRes = await runSql(
        "SELECT database_name, schema_name, table_name, constraint_type, constraint_text, constraint_column_names FROM duckdb_constraints()"
      );
    } catch {
      constraintRes = null;
    }
  }

  if (constraintRes) {
    const idx = colIndexMap(constraintRes);
    const dbI = idx.get("database_name") ?? 0;
    const schI = idx.get("schema_name") ?? 1;
    const tblI = idx.get("table_name") ?? 2;
    const typeI = idx.get("constraint_type") ?? 3;
    const textI = idx.get("constraint_text") ?? 4;
    const colsI = idx.get("constraint_column_names") ?? 5;
    const nameI = idx.get("constraint_name");
    const refTblI = idx.get("referenced_table");
    const refColsI = idx.get("referenced_column_names");

    for (const row of constraintRes.rows) {
      const db = asNonEmptyString(row[dbI]);
      const sch = asNonEmptyString(row[schI]);
      const tbl = asNonEmptyString(row[tblI]);
      const cType = asNonEmptyString(row[typeI])?.toUpperCase();
      const cText = asNonEmptyString(row[textI]) ?? "";
      const cCols = normalizeStringList(row[colsI]);
      const cName = nameI !== undefined ? asNonEmptyString(row[nameI]) : undefined;
      if (!tbl || !cType) continue;
      const fromTable = matchNode(db, sch, tbl);
      if (!fromTable) continue;

      if (cType === "PRIMARY KEY") {
        for (const colName of cCols) {
          const meta = getColumnMeta(colLookup, fromTable, colName);
          if (meta) {
            meta.isPrimaryKey = true;
            meta.nullable = false;
          }
        }
      } else if (cType === "UNIQUE") {
        if (cCols.length === 1) {
          const meta = getColumnMeta(colLookup, fromTable, cCols[0]);
          if (meta) meta.isUnique = true;
        }
      } else if (cType === "NOT NULL") {
        for (const colName of cCols) {
          const meta = getColumnMeta(colLookup, fromTable, colName);
          if (meta) meta.nullable = false;
        }
      } else if (cType === "FOREIGN KEY") {
        let refTableRaw =
          refTblI !== undefined ? asNonEmptyString(row[refTblI]) : undefined;
        let refSchemaRaw: string | undefined;
        let refCols =
          refColsI !== undefined ? normalizeStringList(row[refColsI]) : [];
        let fromCols = cCols;
        let constraintName = cName;

        const parsed = parseDuckDbForeignKeyText(cText);
        if (parsed) {
          if (!refTableRaw) refTableRaw = parsed.toTable;
          refSchemaRaw = parsed.toSchema;
          if (refCols.length === 0) refCols = parsed.toColumns;
          if (fromCols.length === 0) fromCols = parsed.fromColumns;
          if (!constraintName) constraintName = parsed.constraintName;
        }

        if (!refTableRaw || fromCols.length === 0 || refCols.length === 0) {
          continue;
        }
        const toTable =
          matchNode(db, refSchemaRaw ?? sch, refTableRaw) ??
          matchNode(db, undefined, refTableRaw);
        if (!toTable) continue;

        explicitRelations.push({
          id: `fk_${fkSeq++}`,
          fromTable,
          fromColumns: fromCols.map((c) => resolveColumnName(colLookup, fromTable, c)),
          toTable,
          toColumns: refCols.map((c) => resolveColumnName(colLookup, toTable, c)),
          ...(constraintName ? { constraintName } : {}),
          source: "explicit",
          cardinality: "many-to-one",
        });
      }
    }
  }

  // 4. Supplement SQLite sources (DuckDB sqlite extension omits FKs & DDL comments)
  for (const sq of opts?.sqliteSources ?? []) {
    try {
      const escaped = escapeSqlLiteral(sq.filePath);
      const smRes = await runSql(
        `SELECT type, name, sql FROM sqlite_scan('${escaped}', 'sqlite_master') WHERE type IN ('table', 'view')`
      );
      const mappedCatalog = sq.catalog === currentDb ? undefined : sq.catalog;
      for (const row of smRes.rows) {
        const objType = asNonEmptyString(row[0])?.toLowerCase();
        const tblName = asNonEmptyString(row[1]);
        const ddl = asNonEmptyString(row[2]);
        if (!tblName || tblName.startsWith("sqlite_")) continue;
        const target =
          resolveTableName(mappedCatalog, "main", tblName) ??
          resolveTableName(sq.catalog, "main", tblName);
        if (!target) continue;
        const node = nodeByName.get(target);
        if (!node) continue;
        node.kind = objType === "view" ? "view" : "table";
        if (!ddl) continue;

        const parsed = parseSqliteTableDdl(ddl);
        if (parsed.tableComment && !node.comment) {
          node.comment = parsed.tableComment;
        }
        for (const [colName, comment] of parsed.columnComments) {
          const meta = getColumnMeta(colLookup, target, colName);
          if (meta && !meta.comment) meta.comment = comment;
        }
        for (const colName of parsed.primaryKeys) {
          const meta = getColumnMeta(colLookup, target, colName);
          if (meta) {
            meta.isPrimaryKey = true;
            meta.nullable = false;
          }
        }
        for (const colName of parsed.uniqueColumns) {
          const meta = getColumnMeta(colLookup, target, colName);
          if (meta) meta.isUnique = true;
        }
        for (const colName of parsed.notNullColumns) {
          const meta = getColumnMeta(colLookup, target, colName);
          if (meta) meta.nullable = false;
        }
        for (const fk of parsed.foreignKeys) {
          const toTable =
            resolveTableName(mappedCatalog, fk.toSchema ?? "main", fk.toTable) ??
            resolveTableName(sq.catalog, fk.toSchema ?? "main", fk.toTable);
          if (!toTable) continue;
          explicitRelations.push({
            id: `fk_${fkSeq++}`,
            fromTable: target,
            fromColumns: fk.fromColumns.map((c) =>
              resolveColumnName(colLookup, target, c)
            ),
            toTable,
            toColumns: fk.toColumns.map((c) =>
              resolveColumnName(colLookup, toTable, c)
            ),
            ...(fk.constraintName ? { constraintName: fk.constraintName } : {}),
            source: "explicit",
            cardinality: "many-to-one",
          });
        }
      }
    } catch {
      // Ignore if sqlite_scan fails on this source
    }
  }

  // Introspect DuckDB-attached Postgres/MySQL databases via postgres_query/mysql_query
  const nextFkId = () => `fk_${fkSeq++}`;
  for (const remote of opts?.remoteAttachedSources ?? []) {
    const queryFn =
      remote.dialect === "postgres" ? "postgres_query" : "mysql_query";
    const escapedCatalog = escapeSqlLiteral(remote.catalog);
    const remoteRunSql: DiagramSqlRunner = (innerSql) =>
      runSql(
        `SELECT * FROM ${queryFn}('${escapedCatalog}', '${escapeSqlLiteral(innerSql)}')`
      );
    const resolveRemote =
      remote.catalog === currentDb
        ? (sch: string | undefined, tbl: string) =>
            matchNode(remote.catalog, sch, tbl)
        : (sch: string | undefined, tbl: string) =>
            resolveTableName(remote.catalog, sch, tbl);
    if (remote.dialect === "postgres") {
      await applyPostgresDiagramMetadata(
        remoteRunSql,
        nodeByName,
        colLookup,
        resolveRemote,
        explicitRelations,
        nextFkId
      );
    } else {
      await applyMysqlDiagramMetadata(
        remoteRunSql,
        nodeByName,
        colLookup,
        (tbl) => resolveRemote(undefined, tbl),
        explicitRelations,
        nextFkId
      );
    }
  }

  return finalizeRelationsAndFlags(tables, colLookup, explicitRelations);
}

async function applyPostgresDiagramMetadata(
  runSql: DiagramSqlRunner,
  nodeByName: Map<string, DiagramTableNode>,
  colLookup: Map<string, Map<string, DiagramColumnMeta>>,
  resolve: (schemaName: string | undefined, tableName: string) => string | undefined,
  explicitRelations: DiagramRelation[],
  nextFkId: () => string
): Promise<void> {

  try {
    const tblRes = await runSql(`
      SELECT n.nspname AS schema_name,
             c.relname AS table_name,
             c.relkind AS relkind,
             obj_description(c.oid, 'pg_class') AS comment
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%'
        AND c.relkind IN ('r', 'p', 'v', 'm')
    `);
    for (const row of tblRes.rows) {
      const sch = asNonEmptyString(row[0]);
      const tbl = asNonEmptyString(row[1]);
      const kind = asNonEmptyString(row[2]);
      const comment = asNonEmptyString(row[3]);
      if (!tbl) continue;
      const target = resolve(sch, tbl);
      if (!target) continue;
      const node = nodeByName.get(target);
      if (!node) continue;
      node.kind = kind === "v" || kind === "m" ? "view" : "table";
      if (comment && !node.comment) node.comment = comment;
    }
  } catch {
    // Ignore restricted catalog errors
  }

  try {
    const colRes = await runSql(`
      SELECT n.nspname AS schema_name,
             c.relname AS table_name,
             a.attname AS column_name,
             NOT a.attnotnull AS is_nullable,
             col_description(c.oid, a.attnum) AS comment
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%'
        AND c.relkind IN ('r', 'p', 'v', 'm')
        AND a.attnum > 0
        AND NOT a.attisdropped
    `);
    for (const row of colRes.rows) {
      const sch = asNonEmptyString(row[0]);
      const tbl = asNonEmptyString(row[1]);
      const col = asNonEmptyString(row[2]);
      const nullable = asBoolean(row[3]);
      const comment = asNonEmptyString(row[4]);
      if (!tbl || !col) continue;
      const target = resolve(sch, tbl);
      if (!target) continue;
      const meta = getColumnMeta(colLookup, target, col);
      if (!meta) continue;
      if (nullable !== undefined) meta.nullable = nullable;
      if (comment && !meta.comment) meta.comment = comment;
    }
  } catch {
    // Ignore restricted catalog errors
  }

  try {
    const conRes = await runSql(`
      SELECT sn.nspname AS src_schema,
             sc.relname AS src_table,
             con.contype AS contype,
             con.conname AS conname,
             ARRAY(
               SELECT a.attname::text
               FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
               ORDER BY k.ord
             ) AS src_cols,
             tn.nspname AS dst_schema,
             tc.relname AS dst_table,
             ARRAY(
               SELECT a.attname::text
               FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
               ORDER BY k.ord
             ) AS dst_cols
      FROM pg_constraint con
      JOIN pg_class sc ON sc.oid = con.conrelid
      JOIN pg_namespace sn ON sn.oid = sc.relnamespace
      LEFT JOIN pg_class tc ON tc.oid = con.confrelid
      LEFT JOIN pg_namespace tn ON tn.oid = tc.relnamespace
      WHERE sn.nspname NOT IN ('pg_catalog', 'information_schema')
        AND con.contype IN ('p', 'u', 'f')
    `);
    for (const row of conRes.rows) {
      const srcSchema = asNonEmptyString(row[0]);
      const srcTableRaw = asNonEmptyString(row[1]);
      const conType = asNonEmptyString(row[2]);
      const conName = asNonEmptyString(row[3]);
      const srcCols = normalizeStringList(row[4]);
      const dstSchema = asNonEmptyString(row[5]);
      const dstTableRaw = asNonEmptyString(row[6]);
      const dstCols = normalizeStringList(row[7]);
      if (!srcTableRaw || !conType) continue;
      const fromTable = resolve(srcSchema, srcTableRaw);
      if (!fromTable) continue;

      if (conType === "p") {
        for (const c of srcCols) {
          const meta = getColumnMeta(colLookup, fromTable, c);
          if (meta) {
            meta.isPrimaryKey = true;
            meta.nullable = false;
          }
        }
      } else if (conType === "u" && srcCols.length === 1) {
        const meta = getColumnMeta(colLookup, fromTable, srcCols[0]);
        if (meta) meta.isUnique = true;
      } else if (
        conType === "f" &&
        dstTableRaw &&
        srcCols.length > 0 &&
        dstCols.length > 0
      ) {
        const toTable = resolve(dstSchema, dstTableRaw);
        if (!toTable) continue;
        explicitRelations.push({
          id: nextFkId(),
          fromTable,
          fromColumns: srcCols.map((c) =>
            resolveColumnName(colLookup, fromTable, c)
          ),
          toTable,
          toColumns: dstCols.map((c) =>
            resolveColumnName(colLookup, toTable, c)
          ),
          ...(conName ? { constraintName: conName } : {}),
          source: "explicit",
          cardinality: "many-to-one",
        });
      }
    }
  } catch {
    // Ignore restricted catalog errors
  }
}

async function applyMysqlDiagramMetadata(
  runSql: DiagramSqlRunner,
  nodeByName: Map<string, DiagramTableNode>,
  colLookup: Map<string, Map<string, DiagramColumnMeta>>,
  resolve: (tableName: string) => string | undefined,
  explicitRelations: DiagramRelation[],
  nextFkId: () => string
): Promise<void> {

  try {
    const tblRes = await runSql(`
      SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT
      FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
    `);
    for (const row of tblRes.rows) {
      const tbl = asNonEmptyString(row[0]);
      const tType = asNonEmptyString(row[1])?.toUpperCase();
      const comment = asNonEmptyString(row[2]);
      if (!tbl) continue;
      const target = resolve(tbl);
      if (!target) continue;
      const node = nodeByName.get(target);
      if (!node) continue;
      node.kind = tType?.includes("VIEW") ? "view" : "table";
      if (comment && comment.toUpperCase() !== "VIEW" && !node.comment) {
        node.comment = comment;
      }
    }
  } catch {
    // Ignore restricted catalog errors
  }

  try {
    const colRes = await runSql(`
      SELECT TABLE_NAME, COLUMN_NAME, IS_NULLABLE, COLUMN_KEY, COLUMN_COMMENT
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
    `);
    for (const row of colRes.rows) {
      const tbl = asNonEmptyString(row[0]);
      const col = asNonEmptyString(row[1]);
      const nullable = asBoolean(row[2]);
      const colKey = asNonEmptyString(row[3])?.toUpperCase();
      const comment = asNonEmptyString(row[4]);
      if (!tbl || !col) continue;
      const target = resolve(tbl);
      if (!target) continue;
      const meta = getColumnMeta(colLookup, target, col);
      if (!meta) continue;
      if (nullable !== undefined) meta.nullable = nullable;
      if (colKey === "PRI") meta.isPrimaryKey = true;
      if (colKey === "UNI") meta.isUnique = true;
      if (comment && !meta.comment) meta.comment = comment;
    }
  } catch {
    // Ignore restricted catalog errors
  }

  try {
    const fkRes = await runSql(`
      SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME,
             REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
      FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE()
        AND REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION
    `);
    const grouped = new Map<
      string,
      {
        constraintName?: string;
        fromTable: string;
        toTable: string;
        fromCols: string[];
        toCols: string[];
      }
    >();
    for (const row of fkRes.rows) {
      const conName = asNonEmptyString(row[0]);
      const tbl = asNonEmptyString(row[1]);
      const col = asNonEmptyString(row[2]);
      const refTbl = asNonEmptyString(row[3]);
      const refCol = asNonEmptyString(row[4]);
      if (!tbl || !col || !refTbl || !refCol) continue;
      const fromTable = resolve(tbl);
      const toTable = resolve(refTbl);
      if (!fromTable || !toTable) continue;
      const groupKey = `${fromTable}\0${conName ?? `${col}->${refTbl}.${refCol}`}`;
      const existing = grouped.get(groupKey);
      if (existing) {
        existing.fromCols.push(resolveColumnName(colLookup, fromTable, col));
        existing.toCols.push(resolveColumnName(colLookup, toTable, refCol));
      } else {
        grouped.set(groupKey, {
          ...(conName ? { constraintName: conName } : {}),
          fromTable,
          toTable,
          fromCols: [resolveColumnName(colLookup, fromTable, col)],
          toCols: [resolveColumnName(colLookup, toTable, refCol)],
        });
      }
    }
    for (const g of grouped.values()) {
      explicitRelations.push({
        id: nextFkId(),
        fromTable: g.fromTable,
        fromColumns: g.fromCols,
        toTable: g.toTable,
        toColumns: g.toCols,
        ...(g.constraintName ? { constraintName: g.constraintName } : {}),
        source: "explicit",
        cardinality: "many-to-one",
      });
    }
  } catch {
    // Ignore restricted catalog errors
  }
}

export async function extractRemoteDiagramMetadata(
  schema: SchemaInfo,
  dialect: "postgres" | "mysql",
  runSql: DiagramSqlRunner
): Promise<DiagramSchemaData> {
  const { tables, nodeByName, colLookup, resolveTableName } =
    buildNodesFromSchema(schema);
  if (tables.length === 0) {
    return {
      tables: [],
      relations: [],
      hasExplicitForeignKeys: false,
      inferredCount: 0,
    };
  }

  const explicitRelations: DiagramRelation[] = [];
  let fkSeq = 1;
  const nextFkId = () => `fk_${fkSeq++}`;

  if (dialect === "postgres") {
    await applyPostgresDiagramMetadata(
      runSql,
      nodeByName,
      colLookup,
      (sch, tbl) => resolveTableName(undefined, sch, tbl),
      explicitRelations,
      nextFkId
    );
  } else {
    await applyMysqlDiagramMetadata(
      runSql,
      nodeByName,
      colLookup,
      (tbl) => resolveTableName(undefined, undefined, tbl),
      explicitRelations,
      nextFkId
    );
  }

  return finalizeRelationsAndFlags(tables, colLookup, explicitRelations);
}
