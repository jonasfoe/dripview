export type ReadOnlySqlValidation =
  | { ok: true; normalizedSql: string }
  | { ok: false; reason: string };

const ALLOWED_LEADING_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "FROM",
  "VALUES",
  "TABLE",
  "SUMMARIZE",
  "DESCRIBE",
  "DESC",
  "SHOW",
]);

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "CREATE",
  "DROP",
  "ALTER",
  "TRUNCATE",
  "COPY",
  "ATTACH",
  "DETACH",
  "INSTALL",
  "LOAD",
  "EXPORT",
  "IMPORT",
  "CALL",
  "PRAGMA",
  "VACUUM",
  "CHECKPOINT",
]);

const FORBIDDEN_FUNCTIONS = new Set([
  "POSTGRES_QUERY",
  "POSTGRES_EXECUTE",
  "POSTGRES_ATTACH",
  "MYSQL_QUERY",
  "MYSQL_EXECUTE",
  "MYSQL_ATTACH",
  "SQLITE_QUERY",
  "SQLITE_EXECUTE",
  "SQLITE_ATTACH",
  "DUCKDB_SECRETS",
  "WHICH_SECRET",
  "GETENV",
]);

const REJECT_MESSAGE =
  "Only read-only SQL queries (SELECT, WITH, FROM, SUMMARIZE, DESCRIBE, SHOW, EXPLAIN) can be executed by AI. Use dripview_attach_source to attach files or databases.";

type SqlToken =
  | { kind: "word"; value: string }
  | { kind: "punct"; value: ";" | "(" | ")" | "." }
  | { kind: "other" };

function tokenizeUnquotedSql(
  sql: string
): { tokens: SqlToken[] } | { error: string } {
  const tokens: SqlToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment: -- ... \n
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Block comment: /* ... */ (supports nesting for DuckDB / Postgres)
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) {
        return { error: "Unterminated block comment in SQL query." };
      }
      continue;
    }

    // Single-quoted string literal ('...' with '' escape)
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) {
        return { error: "Unterminated string literal in SQL query." };
      }
      tokens.push({ kind: "other" });
      continue;
    }

    // Double-quoted identifier ("..." with "" escape)
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) {
        return { error: "Unterminated quoted identifier in SQL query." };
      }
      tokens.push({ kind: "other" });
      continue;
    }

    // Backtick-quoted identifier (`...` with `` escape)
    if (ch === "`") {
      i++;
      let closed = false;
      while (i < len) {
        if (sql[i] === "`") {
          if (sql[i + 1] === "`") {
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) {
        return { error: "Unterminated backtick identifier in SQL query." };
      }
      tokens.push({ kind: "other" });
      continue;
    }

    // Dollar-quoted string literal ($$...$$ or $tag$...$tag$)
    if (ch === "$") {
      const tagMatch = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx === -1) {
          return { error: "Unterminated dollar-quoted string in SQL query." };
        }
        i = closeIdx + tag.length;
        tokens.push({ kind: "other" });
        continue;
      }
    }

    if (ch === ";" || ch === "(" || ch === ")" || ch === ".") {
      tokens.push({ kind: "punct", value: ch });
      i++;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$]/.test(sql[end])) {
        end++;
      }
      tokens.push({ kind: "word", value: sql.slice(i, end).toUpperCase() });
      i = end;
      continue;
    }

    // Numbers or other operators
    i++;
    tokens.push({ kind: "other" });
  }

  return { tokens };
}

/**
 * Validates that a SQL string submitted by an AI tool is a single read-only query.
 */
export function validateReadOnlySql(sql: string): ReadOnlySqlValidation {
  if (typeof sql !== "string" || sql.trim().length === 0) {
    return { ok: false, reason: "SQL query is empty." };
  }

  const parsed = tokenizeUnquotedSql(sql);
  if ("error" in parsed) {
    return { ok: false, reason: parsed.error };
  }

  const { tokens } = parsed;
  if (tokens.length === 0) {
    return { ok: false, reason: "SQL query is empty." };
  }

  // Allow at most a single trailing semicolon with nothing after it.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.value === ";") {
      if (i < tokens.length - 1) {
        return {
          ok: false,
          reason: "Multiple SQL statements are not allowed in AI queries.",
        };
      }
    }
  }

  const lastToken = tokens[tokens.length - 1];
  const effectiveTokens =
    lastToken.kind === "punct" && lastToken.value === ";"
      ? tokens.slice(0, -1)
      : tokens;

  if (effectiveTokens.length === 0) {
    return { ok: false, reason: "SQL query is empty." };
  }

  // Reject any forbidden keyword or function not immediately preceded by '.' (e.g. t.update).
  for (let i = 0; i < effectiveTokens.length; i++) {
    const tok = effectiveTokens[i];
    if (tok.kind !== "word") continue;
    const prev = i > 0 ? effectiveTokens[i - 1] : undefined;
    if (prev && prev.kind === "punct" && prev.value === ".") {
      continue;
    }
    if (FORBIDDEN_KEYWORDS.has(tok.value)) {
      return { ok: false, reason: REJECT_MESSAGE };
    }
    const next = i + 1 < effectiveTokens.length ? effectiveTokens[i + 1] : undefined;
    if (
      next &&
      next.kind === "punct" &&
      next.value === "(" &&
      FORBIDDEN_FUNCTIONS.has(tok.value)
    ) {
      return {
        ok: false,
        reason: `Function '${tok.value}()' is not permitted in AI read-only queries.`,
      };
    }
  }

  // Determine the leading statement keyword (handling leading parens and EXPLAIN).
  let idx = 0;
  const skipLeadingParens = () => {
    while (idx < effectiveTokens.length) {
      const cur = effectiveTokens[idx];
      if (cur.kind === "punct" && cur.value === "(") {
        idx++;
      } else {
        break;
      }
    }
  };

  skipLeadingParens();
  if (idx >= effectiveTokens.length) {
    return { ok: false, reason: REJECT_MESSAGE };
  }

  let first = effectiveTokens[idx];
  if (first.kind === "word" && first.value === "EXPLAIN") {
    idx++;
    const maybeAnalyze = effectiveTokens[idx];
    if (
      maybeAnalyze &&
      maybeAnalyze.kind === "word" &&
      maybeAnalyze.value === "ANALYZE"
    ) {
      idx++;
    }
    // Optional parenthesized EXPLAIN options, e.g. EXPLAIN (FORMAT JSON) SELECT ...
    const maybeOpenParen = effectiveTokens[idx];
    if (
      maybeOpenParen &&
      maybeOpenParen.kind === "punct" &&
      maybeOpenParen.value === "("
    ) {
      let depth = 1;
      idx++;
      while (idx < effectiveTokens.length && depth > 0) {
        const cur = effectiveTokens[idx];
        if (cur.kind === "punct" && cur.value === "(") depth++;
        else if (cur.kind === "punct" && cur.value === ")") depth--;
        idx++;
      }
    }
    skipLeadingParens();
    if (idx >= effectiveTokens.length) {
      return { ok: false, reason: REJECT_MESSAGE };
    }
    first = effectiveTokens[idx];
  }

  if (first.kind !== "word" || !ALLOWED_LEADING_KEYWORDS.has(first.value)) {
    return { ok: false, reason: REJECT_MESSAGE };
  }

  return { ok: true, normalizedSql: sql.trim() };
}
