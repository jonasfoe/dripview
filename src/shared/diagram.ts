import {
  quoteIdentForDialect,
  quoteTableRefForDialect,
  type SqlDialect,
} from "./filters";
import type { SchemaInfo, SchemaTable } from "./primitives";

export interface DiagramColumnMeta {
  name: string;
  type: string;
  nullable?: boolean;
  isPrimaryKey?: boolean;
  isForeignKey?: boolean;
  isUnique?: boolean;
  comment?: string;
}

export interface DiagramTableNode {
  id: string;
  name: string;
  catalog?: string;
  schema?: string;
  tableName: string;
  kind?: "table" | "view";
  rowCount: number;
  rowCountEstimated?: boolean;
  comment?: string;
  columns: DiagramColumnMeta[];
}

export interface DiagramRelation {
  id: string;
  fromTable: string;
  fromColumns: string[];
  toTable: string;
  toColumns: string[];
  constraintName?: string;
  source: "explicit" | "inferred";
  cardinality: "many-to-one" | "one-to-one";
}

export interface DiagramSchemaData {
  tables: DiagramTableNode[];
  relations: DiagramRelation[];
  hasExplicitForeignKeys: boolean;
  inferredCount: number;
}

export interface ParsedForeignKey {
  constraintName?: string;
  fromColumns: string[];
  toSchema?: string;
  toTable: string;
  toColumns: string[];
}

export interface ParsedSqliteTableDdl {
  tableComment?: string;
  columnComments: Map<string, string>;
  primaryKeys: Set<string>;
  uniqueColumns: Set<string>;
  notNullColumns: Set<string>;
  foreignKeys: ParsedForeignKey[];
}

function unquoteIdent(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/""/g, '"');
  }
  if (t.length >= 2 && t.startsWith("`") && t.endsWith("`")) {
    return t.slice(1, -1).replace(/``/g, "`");
  }
  if (t.length >= 2 && t.startsWith("[") && t.endsWith("]")) {
    return t.slice(1, -1).replace(/]]/g, "]");
  }
  return t;
}

function splitSqlIdentList(listText: string): string[] {
  const items: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < listText.length; i++) {
    const ch = listText[i];
    if (quote) {
      cur += ch;
      if (quote === "[" && ch === "]") {
        if (listText[i + 1] === "]") {
          cur += "]";
          i++;
        } else {
          quote = null;
        }
      } else if (ch === quote) {
        if (listText[i + 1] === quote) {
          cur += quote;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      const cleaned = unquoteIdent(cur);
      if (cleaned) items.push(cleaned);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const last = unquoteIdent(cur);
  if (last) items.push(last);
  return items;
}

function parseTableRefParts(rawRef: string): { schema?: string; table: string } | null {
  const parts: string[] = [];
  let cur = "";
  let quote: string | null = null;
  const trimmed = rawRef.trim();
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      cur += ch;
      if (quote === "[" && ch === "]") {
        if (trimmed[i + 1] === "]") {
          cur += "]";
          i++;
        } else {
          quote = null;
        }
      } else if (ch === quote) {
        if (trimmed[i + 1] === quote) {
          cur += quote;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      quote = ch;
      cur += ch;
    } else if (ch === ".") {
      const ident = unquoteIdent(cur);
      if (ident) parts.push(ident);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = unquoteIdent(cur);
  if (tail) parts.push(tail);
  if (parts.length === 0) return null;
  if (parts.length === 1) return { table: parts[0] };
  return { schema: parts[parts.length - 2], table: parts[parts.length - 1] };
}

const IDENT_PART = `(?:"(?:""|[^"])*"|\`(?:\`\`|[^\`])*\`|\\[(?:\\]\\]|[^\\]])*\\]|[A-Za-z_][A-Za-z0-9_$]*)`;
const TABLE_REF_PART = `${IDENT_PART}(?:\\s*\\.\\s*${IDENT_PART})*`;

const DUCKDB_FK_RE = new RegExp(
  `(?:CONSTRAINT\\s+(${IDENT_PART})\\s+)?FOREIGN\\s+KEY\\s*\\(([^)]+)\\)\\s*REFERENCES\\s+(${TABLE_REF_PART})\\s*\\(([^)]+)\\)`,
  "i"
);

/**
 * Parse a DuckDB/SQL `FOREIGN KEY (c1, c2) REFERENCES [schema.]parent(r1, r2)`
 * constraint text as a version-independent fallback when catalog tables omit
 * `referenced_table` / `referenced_column_names`.
 */
export function parseDuckDbForeignKeyText(
  constraintText: string
): ParsedForeignKey | null {
  if (!constraintText) return null;
  const m = DUCKDB_FK_RE.exec(constraintText);
  if (!m) return null;
  const constraintName = m[1] ? unquoteIdent(m[1]) : undefined;
  const fromColumns = splitSqlIdentList(m[2]);
  const targetRef = parseTableRefParts(m[3]);
  const toColumns = splitSqlIdentList(m[4]);
  if (!targetRef || fromColumns.length === 0 || toColumns.length === 0) {
    return null;
  }
  if (fromColumns.length !== toColumns.length) {
    return null;
  }
  return {
    ...(constraintName ? { constraintName } : {}),
    fromColumns,
    ...(targetRef.schema ? { toSchema: targetRef.schema } : {}),
    toTable: targetRef.table,
    toColumns,
  };
}

function cleanCommentText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:--|\*|\/\*+)\s?/, "").replace(/\s*\*\/\s*$/, "").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .trim();
}

function splitTopLevelDdlItems(body: string): { code: string; comments: string[] }[] {
  const items: { code: string; comments: string[] }[] = [];
  let curCode = "";
  let curComments: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let pendingLeadingComments: string[] = [];

  const flushItem = () => {
    const code = curCode.trim();
    if (code) {
      items.push({ code, comments: curComments });
    }
    curCode = "";
    curComments = [];
  };

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const next = body[i + 1];

    if (quote) {
      curCode += ch;
      if (quote === "[" && ch === "]") {
        if (next === "]") {
          curCode += "]";
          i++;
        } else {
          quote = null;
        }
      } else if (ch === quote) {
        if (next === quote) {
          curCode += quote;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      let end = body.indexOf("\n", i + 2);
      if (end === -1) end = body.length;
      const comment = cleanCommentText(body.slice(i + 2, end));
      if (comment) {
        if (curCode.trim().length > 0) {
          curComments.push(comment);
        } else {
          pendingLeadingComments.push(comment);
        }
      }
      i = end;
      continue;
    }

    if (ch === "/" && next === "*") {
      const end = body.indexOf("*/", i + 2);
      const sliceEnd = end === -1 ? body.length : end;
      const comment = cleanCommentText(body.slice(i + 2, sliceEnd));
      if (comment) {
        if (curCode.trim().length > 0) {
          curComments.push(comment);
        } else {
          pendingLeadingComments.push(comment);
        }
      }
      i = end === -1 ? body.length : end + 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`" || ch === "[") {
      if (curCode.trim().length === 0 && pendingLeadingComments.length > 0) {
        curComments.push(...pendingLeadingComments);
        pendingLeadingComments = [];
      }
      quote = ch;
      curCode += ch;
      continue;
    }

    if (ch === "(") {
      depth++;
      curCode += ch;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      curCode += ch;
      continue;
    }

    if (ch === "," && depth === 0) {
      // Peek for same-line trailing comment right after comma (e.g. `id INT, -- PK`).
      let j = i + 1;
      while (j < body.length && (body[j] === " " || body[j] === "\t")) j++;
      if (body[j] === "-" && body[j + 1] === "-") {
        let end = body.indexOf("\n", j + 2);
        if (end === -1) end = body.length;
        const comment = cleanCommentText(body.slice(j + 2, end));
        if (comment) curComments.push(comment);
        i = end;
      } else if (body[j] === "/" && body[j + 1] === "*") {
        const end = body.indexOf("*/", j + 2);
        const sliceEnd = end === -1 ? body.length : end;
        const comment = cleanCommentText(body.slice(j + 2, sliceEnd));
        if (comment) curComments.push(comment);
        i = end === -1 ? body.length : end + 1;
      }
      flushItem();
      continue;
    }

    if (!/\s/.test(ch) && curCode.trim().length === 0 && pendingLeadingComments.length > 0) {
      curComments.push(...pendingLeadingComments);
      pendingLeadingComments = [];
    }
    curCode += ch;
  }
  flushItem();
  return items;
}

const TABLE_CONSTRAINT_RE =
  /^(?:CONSTRAINT\s+(?:"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|[A-Za-z_][A-Za-z0-9_$]*)\s+)?(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b/i;

const LEADING_IDENT_RE = new RegExp(`^(${IDENT_PART})\\s*([\\s\\S]*)$`);
const INLINE_REF_RE = new RegExp(
  `REFERENCES\\s+(${TABLE_REF_PART})(?:\\s*\\(([^)]+)\\))?`,
  "i"
);
const TABLE_PK_UNIQUE_RE = /^(?:CONSTRAINT\s+(?:"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|[A-Za-z_][A-Za-z0-9_$]*)\s+)?(PRIMARY\s+KEY|UNIQUE)\s*\(([^)]+)\)/i;

/**
 * Parse a SQLite `sqlite_master.sql` CREATE TABLE statement for table/column
 * comments, PK/UNIQUE/NOT NULL flags, and inline or table-level FOREIGN KEYs.
 */
export function parseSqliteTableDdl(ddl: string): ParsedSqliteTableDdl {
  const result: ParsedSqliteTableDdl = {
    columnComments: new Map(),
    primaryKeys: new Set(),
    uniqueColumns: new Set(),
    notNullColumns: new Set(),
    foreignKeys: [],
  };
  if (!ddl || typeof ddl !== "string") return result;

  // Capture leading comments before CREATE TABLE / CREATE VIEW
  const leadingCommentParts: string[] = [];
  let idx = 0;
  while (idx < ddl.length) {
    while (idx < ddl.length && /\s/.test(ddl[idx])) idx++;
    if (ddl[idx] === "-" && ddl[idx + 1] === "-") {
      const end = ddl.indexOf("\n", idx + 2);
      const sliceEnd = end === -1 ? ddl.length : end;
      const text = cleanCommentText(ddl.slice(idx + 2, sliceEnd));
      if (text) leadingCommentParts.push(text);
      idx = end === -1 ? ddl.length : end + 1;
      continue;
    }
    if (ddl[idx] === "/" && ddl[idx + 1] === "*") {
      const end = ddl.indexOf("*/", idx + 2);
      const sliceEnd = end === -1 ? ddl.length : end;
      const text = cleanCommentText(ddl.slice(idx + 2, sliceEnd));
      if (text) leadingCommentParts.push(text);
      idx = end === -1 ? ddl.length : end + 2;
      continue;
    }
    break;
  }
  if (leadingCommentParts.length > 0) {
    result.tableComment = leadingCommentParts.join(" ");
  }

  // Locate outer column/constraint list parentheses of CREATE TABLE ... (...)
  const rest = ddl.slice(idx);
  const createMatch = /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i.exec(rest);
  if (!createMatch) return result;

  let openIdx = -1;
  let quote: string | null = null;
  for (let i = idx + createMatch[0].length; i < ddl.length; i++) {
    const ch = ddl[i];
    if (quote) {
      if (quote === "[" && ch === "]") {
        if (ddl[i + 1] === "]") i++;
        else quote = null;
      } else if (ch === quote) {
        if (ddl[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`" || ch === "[") {
      quote = ch;
    } else if (ch === "(") {
      openIdx = i;
      break;
    }
  }
  if (openIdx === -1) return result;

  let closeIdx = -1;
  let depth = 0;
  quote = null;
  for (let i = openIdx; i < ddl.length; i++) {
    const ch = ddl[i];
    const next = ddl[i + 1];
    if (quote) {
      if (quote === "[" && ch === "]") {
        if (next === "]") i++;
        else quote = null;
      } else if (ch === quote) {
        if (next === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      const end = ddl.indexOf("\n", i + 2);
      i = end === -1 ? ddl.length : end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = ddl.indexOf("*/", i + 2);
      i = end === -1 ? ddl.length : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`" || ch === "[") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) return result;

  const body = ddl.slice(openIdx + 1, closeIdx);
  const items = splitTopLevelDdlItems(body);
  for (const item of items) {
    const constraintCheck = TABLE_CONSTRAINT_RE.exec(item.code);
    if (constraintCheck) {
      const fk = parseDuckDbForeignKeyText(item.code);
      if (fk) {
        result.foreignKeys.push(fk);
        continue;
      }
      const pkUq = TABLE_PK_UNIQUE_RE.exec(item.code);
      if (pkUq) {
        const kw = pkUq[1].toUpperCase().replace(/\s+/g, " ");
        const cols = splitSqlIdentList(pkUq[2]);
        for (const c of cols) {
          if (kw === "PRIMARY KEY") {
            result.primaryKeys.add(c);
            result.notNullColumns.add(c);
          } else if (kw === "UNIQUE" && cols.length === 1) {
            result.uniqueColumns.add(c);
          }
        }
      }
      continue;
    }

    const colMatch = LEADING_IDENT_RE.exec(item.code);
    if (!colMatch) continue;
    const colName = unquoteIdent(colMatch[1]);
    const defRest = colMatch[2];
    if (!colName) continue;

    if (item.comments.length > 0) {
      result.columnComments.set(colName, item.comments.join(" "));
    }
    if (/\bPRIMARY\s+KEY\b/i.test(defRest)) {
      result.primaryKeys.add(colName);
      result.notNullColumns.add(colName);
    }
    if (/\bUNIQUE\b/i.test(defRest)) {
      result.uniqueColumns.add(colName);
    }
    if (/\bNOT\s+NULL\b/i.test(defRest)) {
      result.notNullColumns.add(colName);
    }
    const refMatch = INLINE_REF_RE.exec(defRest);
    if (refMatch) {
      const targetRef = parseTableRefParts(refMatch[1]);
      if (targetRef) {
        const refCols = refMatch[2]
          ? splitSqlIdentList(refMatch[2])
          : [colName];
        if (refCols.length === 1) {
          result.foreignKeys.push({
            fromColumns: [colName],
            ...(targetRef.schema ? { toSchema: targetRef.schema } : {}),
            toTable: targetRef.table,
            toColumns: refCols,
          });
        }
      }
    }
  }

  return result;
}

function normalizeSingularVariants(raw: string): string[] {
  const lower = raw.toLowerCase();
  const variants = new Set<string>();
  const addForms = (s: string) => {
    variants.add(s);
    if (s.endsWith("ies") && s.length > 3) {
      variants.add(s.slice(0, -3) + "y");
    }
    if (s.endsWith("es") && s.length > 2) {
      variants.add(s.slice(0, -2));
    }
    if (s.endsWith("s") && s.length > 1) {
      variants.add(s.slice(0, -1));
    }
  };
  addForms(lower);
  const compact = lower.replace(/_/g, "");
  if (compact !== lower) {
    addForms(compact);
  }
  return Array.from(variants);
}

function extractFkBaseName(colName: string): string | null {
  const snake = colName.match(/^([A-Za-z][A-Za-z0-9_]*)_id$/i);
  if (snake) return snake[1].toLowerCase();
  const camel = colName.match(/^([A-Za-z][A-Za-z0-9]*)Id$/);
  if (camel) {
    return camel[1]
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase();
  }
  return null;
}

function relationSignature(
  fromTable: string,
  fromColumns: readonly string[],
  toTable: string,
  toColumns: readonly string[]
): string {
  return `${fromTable}\0${fromColumns.join(",")}\0${toTable}\0${toColumns.join(",")}`;
}

/**
 * Infer candidate `*_id` / `*Id` foreign-key relationships when explicit FKs
 * are absent or incomplete, deduplicating against existing explicit relations.
 */
export function inferSchemaRelations(
  tables: readonly DiagramTableNode[],
  existingExplicit: readonly DiagramRelation[]
): DiagramRelation[] {
  const existingSigs = new Set<string>();
  const explicitFromCols = new Set<string>();
  for (const rel of existingExplicit) {
    existingSigs.add(
      relationSignature(rel.fromTable, rel.fromColumns, rel.toTable, rel.toColumns)
    );
    if (rel.fromColumns.length === 1) {
      explicitFromCols.add(`${rel.fromTable}\0${rel.fromColumns[0]}`);
    }
  }

  // Index tables by lowercase tableName variants
  const tablesByVariant = new Map<string, DiagramTableNode[]>();
  for (const t of tables) {
    for (const v of normalizeSingularVariants(t.tableName)) {
      const list = tablesByVariant.get(v) ?? [];
      list.push(t);
      tablesByVariant.set(v, list);
    }
  }

  const inferred: DiagramRelation[] = [];
  let seq = 1;

  for (const from of tables) {
    for (const col of from.columns) {
      if (col.isPrimaryKey) continue;
      if (explicitFromCols.has(`${from.name}\0${col.name}`)) continue;
      const base = extractFkBaseName(col.name);
      if (!base) continue;

      const baseVariants = normalizeSingularVariants(base);
      const candidateSet = new Set<DiagramTableNode>();
      for (const v of baseVariants) {
        for (const t of tablesByVariant.get(v) ?? []) {
          if (t.name !== from.name) candidateSet.add(t);
        }
      }
      if (candidateSet.size === 0) continue;

      // Prefer same-catalog/same-schema match if multiple tables share the name
      let candidates = Array.from(candidateSet);
      if (candidates.length > 1) {
        const sameSchema = candidates.filter(
          (c) => c.catalog === from.catalog && c.schema === from.schema
        );
        if (sameSchema.length === 1) {
          candidates = sameSchema;
        }
      }
      if (candidates.length !== 1) continue;
      const target = candidates[0];

      const colLower = col.name.toLowerCase();
      const targetCol =
        target.columns.find((tc) => tc.name.toLowerCase() === colLower) ??
        target.columns.find((tc) => tc.isPrimaryKey && tc.name.toLowerCase() === "id") ??
        target.columns.find((tc) => tc.name.toLowerCase() === "id");
      if (!targetCol) continue;

      const sig = relationSignature(from.name, [col.name], target.name, [targetCol.name]);
      if (existingSigs.has(sig)) continue;
      existingSigs.add(sig);

      const isOneToOne = Boolean(col.isUnique || col.isPrimaryKey);
      inferred.push({
        id: `inferred_${seq++}`,
        fromTable: from.name,
        fromColumns: [col.name],
        toTable: target.name,
        toColumns: [targetCol.name],
        source: "inferred",
        cardinality: isOneToOne ? "one-to-one" : "many-to-one",
      });
    }
  }

  return inferred;
}

export function buildJoinSqlForRelation(
  rel: DiagramRelation,
  schemaTables: readonly SchemaTable[],
  dialect: SqlDialect = "duckdb"
): string {
  const fromRef = quoteTableRefForDialect(rel.fromTable, schemaTables, dialect);
  const toRef = quoteTableRefForDialect(rel.toTable, schemaTables, dialect);
  const onParts = rel.fromColumns.map((col, idx) => {
    const targetCol = rel.toColumns[idx] ?? rel.toColumns[0] ?? col;
    return `a.${quoteIdentForDialect(col, dialect)} = b.${quoteIdentForDialect(targetCol, dialect)}`;
  });
  return `SELECT *\nFROM ${fromRef} AS a\nJOIN ${toRef} AS b\n  ON ${onParts.join("\n AND ")}`;
}

export function buildFallbackDiagramData(schema: SchemaInfo): DiagramSchemaData {
  const tables: DiagramTableNode[] = schema.tables.map((t) => ({
    id: t.name,
    name: t.name,
    ...(t.catalog !== undefined ? { catalog: t.catalog } : {}),
    ...(t.schema !== undefined ? { schema: t.schema } : {}),
    tableName: t.tableName ?? t.name,
    rowCount: t.rowCount,
    ...(t.rowCountEstimated ? { rowCountEstimated: true } : {}),
    columns: t.columns.map((c) => ({
      name: c.name,
      type: c.type,
    })),
  }));
  const inferred = inferSchemaRelations(tables, []);
  return {
    tables,
    relations: inferred,
    hasExplicitForeignKeys: false,
    inferredCount: inferred.length,
  };
}
