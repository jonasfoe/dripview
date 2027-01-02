import * as vscode from "vscode";
import {
  quoteIdentForDialect,
  type SchemaInfo,
  type SchemaTable,
  type SqlDialect,
} from "../shared/types";
import { findStatementAtOffset } from "./sqlStatement";

export interface SqlCompletionCandidate {
  label: string;
  kind: "table" | "column";
  insertText: string;
  detail?: string;
  sortText: string;
}

export interface SqlCompletionHost {
  isCompletionEnabled(document: vscode.TextDocument): boolean;
  getTargetDialect(document: vscode.TextDocument): SqlDialect;
  getCachedSchema(
    document: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<SchemaInfo | null>;
}

const RESERVED_SQL_WORDS = new Set([
  "select", "from", "where", "order", "group", "table", "user", "index",
  "key", "limit", "offset", "join", "on", "as", "by", "in", "is", "and",
  "or", "not", "null", "values", "set", "update", "delete", "insert",
  "create", "drop", "alter", "view", "schema", "primary", "foreign",
  "references", "constraint", "default", "check", "case", "when", "then",
  "else", "end", "union", "all", "distinct", "having", "into", "desc", "asc",
]);

const NON_ALIAS_KEYWORDS = new Set([
  ...RESERVED_SQL_WORDS,
  "inner", "left", "right", "full", "cross", "outer", "natural", "using",
  "except", "intersect", "window", "qualify", "for", "with", "returning",
  "conflict", "do", "nothing", "lateral", "pivot", "unpivot", "sample",
  "tablesample", "straight_join", "force", "use", "ignore",
]);

const PG_BARE_IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const GENERAL_BARE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const IDENT_PART_SRC =
  "`(?:[^`]|``)+`|\"(?:[^\"\"]|\"\")+\"|[A-Za-z_][A-Za-z0-9_$]*";
const TABLE_CLAUSE_RE = new RegExp(
  `(?:^|[^\\w$])(?:FROM|JOIN|UPDATE|INTO)\\s+(${IDENT_PART_SRC}(?:\\s*\\.\\s*${IDENT_PART_SRC}){0,2})(?:\\s+(?:AS\\s+)?([A-Za-z_][A-Za-z0-9_$]*))?`,
  "gi"
);
const DOT_QUALIFIER_RE = new RegExp(
  `(${IDENT_PART_SRC}(?:\\s*\\.\\s*${IDENT_PART_SRC})*)\\s*\\.\\s*(["\`]?)([\\w$]*)$`
);
const TABLE_POSITION_RE =
  /(?:^|[^\w$])(?:FROM|JOIN|INTO|UPDATE|TABLE|DESCRIBE|DESC)\s+(["`]?)([\w$]*)$/i;

export function formatIdentifierForCompletion(
  name: string,
  dialect: SqlDialect,
  alreadyQuoted = false
): string {
  if (alreadyQuoted) {
    return name;
  }
  const lower = name.toLowerCase();
  if (!RESERVED_SQL_WORDS.has(lower)) {
    if (dialect === "postgres" && PG_BARE_IDENT_RE.test(name)) {
      return name;
    }
    if (dialect !== "postgres" && GENERAL_BARE_IDENT_RE.test(name)) {
      return name;
    }
  }
  return quoteIdentForDialect(name, dialect);
}

export function formatTableRefForCompletion(
  table: SchemaTable,
  dialect: SqlDialect,
  alreadyQuoted = false
): string {
  let segments: string[];
  if (table.catalog && table.tableName) {
    segments =
      table.schema && table.schema !== "main"
        ? [table.catalog, table.schema, table.tableName]
        : [table.catalog, table.tableName];
  } else if (
    table.schema &&
    table.schema !== "main" &&
    table.schema !== "public" &&
    table.tableName
  ) {
    segments = [table.schema, table.tableName];
  } else if (table.tableName) {
    segments = [table.tableName];
  } else {
    segments = table.name.includes(".") ? table.name.split(".") : [table.name];
  }

  if (segments.length === 1) {
    return formatIdentifierForCompletion(segments[0], dialect, alreadyQuoted);
  }
  return segments
    .map((seg, idx) =>
      formatIdentifierForCompletion(seg, dialect, idx === 0 && alreadyQuoted)
    )
    .join(".");
}

function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1).replace(/``/g, "`");
  }
  return trimmed;
}

function splitQualifiedIdent(raw: string): string[] {
  const parts: string[] = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && (/\s/.test(raw[i]) || raw[i] === ".")) i++;
    if (i >= len) break;
    if (raw[i] === '"' || raw[i] === "`") {
      const q = raw[i];
      let buf = q;
      i++;
      while (i < len) {
        buf += raw[i];
        if (raw[i] === q) {
          if (raw[i + 1] === q) {
            buf += raw[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      parts.push(unquoteIdent(buf));
    } else {
      let start = i;
      while (i < len && !/\s/.test(raw[i]) && raw[i] !== ".") i++;
      parts.push(raw.slice(start, i));
    }
  }
  return parts;
}

function readDollarQuoteTag(text: string, pos: number): string | null {
  if (text[pos] !== "$") return null;
  const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(pos));
  return match ? match[0] : null;
}

type SqlScanSpan = {
  kind: "comment" | "string" | "ident";
  end: number;
  unclosed: boolean;
};

/**
 * Shared dialect-aware lexer step for comments, single-quoted strings,
 * dollar-quoted strings, and quoted identifiers. Returns `null` when
 * `text[pos]` is ordinary SQL code.
 */
function scanSqlStep(
  text: string,
  pos: number,
  limit: number,
  dialect: SqlDialect
): SqlScanSpan | null {
  const supportsNestedBlock = dialect === "duckdb" || dialect === "postgres";
  const supportsDollarQuote = dialect === "duckdb" || dialect === "postgres";
  const supportsHashComment = dialect === "mysql";
  const supportsBackslashEscape = dialect === "mysql";

  const ch = text[pos];
  const next = text[pos + 1];

  // Line comment: -- ...
  if (ch === "-" && next === "-") {
    let i = pos + 2;
    while (i < limit && text[i] !== "\n") i++;
    return { kind: "comment", end: i < limit ? i + 1 : limit, unclosed: i >= limit };
  }

  // MySQL line comment: # ...
  if (supportsHashComment && ch === "#") {
    let i = pos + 1;
    while (i < limit && text[i] !== "\n") i++;
    return { kind: "comment", end: i < limit ? i + 1 : limit, unclosed: i >= limit };
  }

  // Block comment: /* ... */
  if (ch === "/" && next === "*") {
    let i = pos + 2;
    let depth = 1;
    while (i < limit && depth > 0) {
      if (supportsNestedBlock && text[i] === "/" && text[i + 1] === "*") {
        depth++;
        i += 2;
      } else if (text[i] === "*" && text[i + 1] === "/") {
        depth--;
        i += 2;
      } else {
        i++;
      }
    }
    return { kind: "comment", end: i, unclosed: depth > 0 };
  }

  // Single-quoted string literal: '...'
  if (ch === "'") {
    let i = pos + 1;
    while (i < limit) {
      if (supportsBackslashEscape && text[i] === "\\") {
        if (i + 1 >= limit) {
          return { kind: "string", end: limit, unclosed: true };
        }
        i += 2;
        continue;
      }
      if (text[i] === "'") {
        if (i + 1 < text.length && text[i + 1] === "'") {
          if (i + 1 >= limit) {
            return { kind: "string", end: limit, unclosed: true };
          }
          i += 2;
          continue;
        }
        return { kind: "string", end: i + 1, unclosed: false };
      }
      i++;
    }
    return { kind: "string", end: limit, unclosed: true };
  }

  // Dollar-quoted string: $tag$...$tag$
  if (supportsDollarQuote && ch === "$") {
    const tag = readDollarQuoteTag(text, pos);
    if (tag) {
      const closeIdx = text.indexOf(tag, pos + tag.length);
      if (closeIdx === -1 || closeIdx + tag.length > limit) {
        return { kind: "string", end: limit, unclosed: true };
      }
      return { kind: "string", end: closeIdx + tag.length, unclosed: false };
    }
  }

  // Quoted identifier: "..." or `...`
  if (ch === '"' || ch === "`") {
    let i = pos + 1;
    while (i < limit) {
      if (text[i] === ch) {
        if (i + 1 < text.length && text[i + 1] === ch) {
          i += 2;
          continue;
        }
        return { kind: "ident", end: i + 1, unclosed: false };
      }
      i++;
    }
    return { kind: "ident", end: limit, unclosed: true };
  }

  return null;
}

export function isInsideStringOrComment(
  text: string,
  offset: number,
  dialect: SqlDialect
): boolean {
  const limit = Math.max(0, Math.min(offset, text.length));
  let i = 0;
  while (i < limit) {
    const span = scanSqlStep(text, i, limit, dialect);
    if (span) {
      if (span.unclosed && span.kind !== "ident") {
        return true;
      }
      i = span.end;
      continue;
    }
    i++;
  }
  return false;
}

function getStatementBounds(
  text: string,
  offset: number,
  dialect: SqlDialect
): { start: number; end: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const atCursor = findStatementAtOffset(text, clamped, dialect);
  if (
    atCursor.kind === "statement" &&
    clamped >= atCursor.span.startOffset &&
    clamped <= atCursor.span.endOffset
  ) {
    return { start: atCursor.span.startOffset, end: atCursor.span.endOffset };
  }

  // Fallback for incomplete / trailing statements: split on unquoted top-level semicolons.
  let start = 0;
  let end = text.length;
  let i = 0;
  while (i < text.length) {
    const span = scanSqlStep(text, i, text.length, dialect);
    if (span) {
      if (span.unclosed && span.kind === "string") break;
      i = span.end;
      continue;
    }
    if (text[i] === ";") {
      if (i < clamped) {
        start = i + 1;
      } else {
        end = i;
        break;
      }
    }
    i++;
  }
  return { start, end };
}

function stripStringsAndComments(stmtText: string, dialect: SqlDialect): string {
  const out: string[] = [];
  let i = 0;
  while (i < stmtText.length) {
    const span = scanSqlStep(stmtText, i, stmtText.length, dialect);
    if (span && span.kind !== "ident") {
      for (let k = i; k < span.end; k++) {
        out.push(stmtText[k] === "\n" ? "\n" : " ");
      }
      i = span.end;
      continue;
    }
    if (span && span.kind === "ident") {
      out.push(stmtText.slice(i, span.end));
      i = span.end;
      continue;
    }
    out.push(stmtText[i]);
    i++;
  }
  return out.join("");
}

function buildTableLookup(schema: SchemaInfo): Map<string, SchemaTable> {
  const map = new Map<string, SchemaTable>();
  for (const t of schema.tables) {
    const keys: string[] = [t.name.toLowerCase()];
    if (t.tableName) {
      keys.push(t.tableName.toLowerCase());
      if (t.schema) {
        keys.push(`${t.schema}.${t.tableName}`.toLowerCase());
      }
      if (t.catalog) {
        keys.push(`${t.catalog}.${t.tableName}`.toLowerCase());
        if (t.schema) {
          keys.push(`${t.catalog}.${t.schema}.${t.tableName}`.toLowerCase());
        }
      }
    }
    for (const k of keys) {
      if (!map.has(k)) {
        map.set(k, t);
      }
    }
  }
  return map;
}

export function extractTableReferences(
  stmtText: string,
  schema: SchemaInfo,
  dialect: SqlDialect = "duckdb"
): { referencedTables: SchemaTable[]; aliases: Map<string, SchemaTable> } {
  const cleaned = stripStringsAndComments(stmtText, dialect);
  const lookup = buildTableLookup(schema);
  const aliases = new Map<string, SchemaTable>();
  const seenTables = new Set<SchemaTable>();
  const referencedTables: SchemaTable[] = [];

  for (const t of schema.tables) {
    aliases.set(t.name.toLowerCase(), t);
    if (t.tableName) {
      const bare = t.tableName.toLowerCase();
      if (!aliases.has(bare)) {
        aliases.set(bare, t);
      }
      if (t.schema) {
        aliases.set(`${t.schema}.${t.tableName}`.toLowerCase(), t);
      }
      if (t.catalog && t.schema) {
        aliases.set(`${t.catalog}.${t.schema}.${t.tableName}`.toLowerCase(), t);
      } else if (t.catalog) {
        aliases.set(`${t.catalog}.${t.tableName}`.toLowerCase(), t);
      }
    }
  }

  TABLE_CLAUSE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TABLE_CLAUSE_RE.exec(cleaned)) !== null) {
    const rawRef = match[1];
    const rawAlias = match[2];
    const parts = splitQualifiedIdent(rawRef).map((p) => p.toLowerCase());
    const table = lookup.get(parts.join("."));
    if (!table) continue;
    if (!seenTables.has(table)) {
      seenTables.add(table);
      referencedTables.push(table);
    }
    if (rawAlias) {
      const aliasLower = rawAlias.toLowerCase();
      if (!NON_ALIAS_KEYWORDS.has(aliasLower)) {
        aliases.set(aliasLower, table);
      }
    }
  }

  return { referencedTables, aliases };
}

function tableDetail(table: SchemaTable): string {
  return table.rowCount >= 0
    ? `${table.rowCount.toLocaleString()} rows`
    : "table";
}

function columnDetail(colType: string, table: SchemaTable): string {
  return colType ? `${colType} · ${table.name}` : table.name;
}

export function computeSqlCompletions(params: {
  text: string;
  offset: number;
  schema: SchemaInfo;
  dialect: SqlDialect;
  maxUnscopedColumns?: number;
}): SqlCompletionCandidate[] {
  const { text, offset, schema, dialect, maxUnscopedColumns = 1000 } = params;
  if (!schema.tables || schema.tables.length === 0) {
    return [];
  }
  if (isInsideStringOrComment(text, offset, dialect)) {
    return [];
  }

  const bounds = getStatementBounds(text, offset, dialect);
  const stmtText = text.slice(bounds.start, bounds.end);
  const prefix = text.slice(bounds.start, Math.max(bounds.start, offset));
  const { referencedTables, aliases } = extractTableReferences(
    stmtText,
    schema,
    dialect
  );

  // 1. Dot-qualified context: `alias.`, `"Artist".`, `analytics.`, etc.
  const dotMatch = DOT_QUALIFIER_RE.exec(prefix);
  if (dotMatch) {
    const qualParts = splitQualifiedIdent(dotMatch[1]).map((p) =>
      p.toLowerCase()
    );
    const qualKey = qualParts.join(".");
    const alreadyQuoted = Boolean(dotMatch[2]);

    const matchedTable = aliases.get(qualKey);
    if (matchedTable) {
      return matchedTable.columns.map((col) => ({
        label: col.name,
        kind: "column",
        insertText: formatIdentifierForCompletion(
          col.name,
          dialect,
          alreadyQuoted
        ),
        detail: columnDetail(col.type, matchedTable),
        sortText: `0_${col.name.toLowerCase()}`,
      }));
    }

    const schemaTables = schema.tables.filter((t) => {
      if (qualParts.length === 1) {
        return (
          t.schema?.toLowerCase() === qualKey ||
          t.catalog?.toLowerCase() === qualKey
        );
      }
      if (qualParts.length === 2 && t.catalog && t.schema) {
        return (
          `${t.catalog}.${t.schema}`.toLowerCase() === qualKey
        );
      }
      return false;
    });
    if (schemaTables.length > 0) {
      return schemaTables.map((t) => {
        const shortName = t.tableName ?? t.name;
        return {
          label: shortName,
          kind: "table",
          insertText: formatIdentifierForCompletion(
            shortName,
            dialect,
            alreadyQuoted
          ),
          detail: tableDetail(t),
          sortText: `0_${shortName.toLowerCase()}`,
        };
      });
    }
    return [];
  }

  // 2. Table-position context: after FROM / JOIN / INTO / UPDATE / TABLE / DESCRIBE / DESC.
  const tablePosMatch = TABLE_POSITION_RE.exec(prefix);
  if (tablePosMatch) {
    const alreadyQuoted = Boolean(tablePosMatch[1]);
    return schema.tables.map((t) => ({
      label: t.name,
      kind: "table",
      insertText: formatTableRefForCompletion(t, dialect, alreadyQuoted),
      detail: tableDetail(t),
      sortText: `0_${t.name.toLowerCase()}`,
    }));
  }

  // 3. General / column context: referenced columns -> all tables -> other columns (capped).
  const alreadyQuoted = /["`][\w$]*$/.test(prefix);
  const candidates: SqlCompletionCandidate[] = [];
  const referencedSet = new Set(referencedTables);

  for (const table of referencedTables) {
    for (const col of table.columns) {
      candidates.push({
        label: col.name,
        kind: "column",
        insertText: formatIdentifierForCompletion(
          col.name,
          dialect,
          alreadyQuoted
        ),
        detail: columnDetail(col.type, table),
        sortText: `0_${col.name.toLowerCase()}`,
      });
    }
  }

  for (const table of schema.tables) {
    candidates.push({
      label: table.name,
      kind: "table",
      insertText: formatTableRefForCompletion(table, dialect, alreadyQuoted),
      detail: tableDetail(table),
      sortText: `1_${table.name.toLowerCase()}`,
    });
  }

  let unscopedCount = 0;
  for (const table of schema.tables) {
    if (referencedSet.has(table)) continue;
    for (const col of table.columns) {
      if (unscopedCount >= maxUnscopedColumns) {
        return candidates;
      }
      candidates.push({
        label: col.name,
        kind: "column",
        insertText: formatIdentifierForCompletion(
          col.name,
          dialect,
          alreadyQuoted
        ),
        detail: columnDetail(col.type, table),
        sortText: `2_${col.name.toLowerCase()}`,
      });
      unscopedCount++;
    }
  }

  return candidates;
}

export class SqlCompletionProvider
  implements vscode.CompletionItemProvider, vscode.Disposable
{
  constructor(private readonly host: SqlCompletionHost) {}

  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.CompletionItem[] | undefined> {
    if (document.languageId !== "sql") {
      return undefined;
    }
    if (!this.host.isCompletionEnabled(document)) {
      return undefined;
    }
    if (token.isCancellationRequested) {
      return undefined;
    }

    const schema = await this.host.getCachedSchema(document, token);
    if (!schema || schema.tables.length === 0 || token.isCancellationRequested) {
      return undefined;
    }

    const dialect = this.host.getTargetDialect(document);
    const candidates = computeSqlCompletions({
      text: document.getText(),
      offset: document.offsetAt(position),
      schema,
      dialect,
    });
    if (candidates.length === 0) {
      return undefined;
    }

    return candidates.map((c) => {
      const item = new vscode.CompletionItem(
        c.label,
        c.kind === "table"
          ? vscode.CompletionItemKind.Struct
          : vscode.CompletionItemKind.Field
      );
      item.insertText = c.insertText;
      item.detail = c.detail;
      item.sortText = c.sortText;
      item.filterText = c.label;
      return item;
    });
  }

  dispose(): void {
    // No owned resources.
  }
}
