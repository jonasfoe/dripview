import type { SqlDialect } from "../shared/types";

export interface SqlStatementSpan {
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  text: string;
}

export interface FindSqlStatementsResult {
  statements: SqlStatementSpan[];
  ambiguousReason?: string;
}

export type CursorStatementResolution =
  | { kind: "statement"; span: SqlStatementSpan }
  | { kind: "empty" }
  | { kind: "ambiguous"; reason: string };

interface LexWord {
  upper: string;
  startOffset: number;
  endOffset: number;
}

interface RawSegment {
  start: number;
  end: number;
  words: LexWord[];
  hasToken: boolean;
}

function buildLineStarts(sql: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, hi);
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch);
}

function isIdentContinue(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Trim leading/trailing whitespace and comment-only runs from a raw SQL slice,
 * returning the trimmed `[startOffset, endOffset]` bounds.
 */
function trimSegmentBounds(
  sql: string,
  rawStart: number,
  rawEnd: number,
  dialect: SqlDialect
): { start: number; end: number } | null {
  let s = rawStart;
  while (s < rawEnd) {
    const ch = sql[s];
    if (/\s/.test(ch)) {
      s++;
      continue;
    }
    const isDashComment =
      ch === "-" &&
      sql[s + 1] === "-" &&
      (dialect !== "mysql" ||
        s + 2 >= rawEnd ||
        /[ \t\n\r\v\f\x00-\x1f]/.test(sql[s + 2]));
    const isHashComment = dialect === "mysql" && ch === "#";
    if (isDashComment || isHashComment) {
      s += isHashComment ? 1 : 2;
      while (s < rawEnd && sql[s] !== "\n") {
        s++;
      }
      continue;
    }
    if (ch === "/" && sql[s + 1] === "*") {
      // Keep MySQL/MariaDB executable comments as part of the statement body.
      if (
        dialect === "mysql" &&
        (sql[s + 2] === "!" ||
          ((sql[s + 2] === "M" || sql[s + 2] === "m") && sql[s + 3] === "!"))
      ) {
        break;
      }
      if (dialect === "postgres" || dialect === "duckdb") {
        let depth = 1;
        s += 2;
        while (s < rawEnd && depth > 0) {
          if (sql[s] === "/" && sql[s + 1] === "*") {
            depth++;
            s += 2;
          } else if (sql[s] === "*" && sql[s + 1] === "/") {
            depth--;
            s += 2;
          } else {
            s++;
          }
        }
        continue;
      } else {
        const end = sql.indexOf("*/", s + 2);
        if (end === -1 || end + 2 > rawEnd) {
          break;
        }
        s = end + 2;
        continue;
      }
    }
    break;
  }

  let e = rawEnd;
  while (e > s && /\s/.test(sql[e - 1])) {
    e--;
  }
  if (s >= e) return null;
  return { start: s, end: e };
}

function detectAmbiguityInSegment(
  words: readonly LexWord[],
  dialect: SqlDialect
): string | undefined {
  if (words.length === 0) return undefined;
  const first = words[0].upper;
  if (first === "DELIMITER") {
    return "DELIMITER directive detected; select the exact SQL to run or switch to multi-statement mode.";
  }
  if (dialect === "mysql") {
    // Compound routine/trigger definitions may contain internal semicolons inside BEGIN ... END.
    const isRoutine =
      first === "CREATE" &&
      words.some(
        (w, idx) =>
          idx > 0 &&
          idx <= 6 &&
          (w.upper === "PROCEDURE" ||
            w.upper === "FUNCTION" ||
            w.upper === "TRIGGER" ||
            w.upper === "EVENT")
      );
    const hasBeginKeyword = words.some((w) => w.upper === "BEGIN");
    const hasEndKeyword = words.some((w) => w.upper === "END");
    if (isRoutine && (hasBeginKeyword || hasEndKeyword)) {
      return "Compound routine block (BEGIN ... END) detected; select the exact statement to run.";
    }
    if (first === "BEGIN" && words.length > 1) {
      return "Compound BEGIN ... END block detected; select the exact statement to run.";
    }
  }
  return undefined;
}

export function findSqlStatements(
  sql: string,
  dialect: SqlDialect = "duckdb"
): FindSqlStatementsResult {
  const len = sql.length;
  const lineStarts = buildLineStarts(sql);
  const segments: RawSegment[] = [];
  let segStart = 0;
  let words: LexWord[] = [];
  let hasToken = false;
  let execCommentDepth = 0;
  let ambiguousReason: string | undefined;
  let i = 0;

  const pushSegment = (rawEnd: number): void => {
    if (hasToken) {
      segments.push({ start: segStart, end: rawEnd, words, hasToken });
    }
    words = [];
    hasToken = false;
    segStart = rawEnd + 1;
  };

  while (i < len) {
    const ch = sql[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (execCommentDepth > 0 && ch === "*" && sql[i + 1] === "/") {
      execCommentDepth--;
      i += 2;
      continue;
    }

    // Line comments: -- (and # in MySQL)
    const isDashComment =
      ch === "-" &&
      sql[i + 1] === "-" &&
      (dialect !== "mysql" ||
        i + 2 >= len ||
        /[ \t\n\r\v\f\x00-\x1f]/.test(sql[i + 2]));
    const isHashComment = dialect === "mysql" && ch === "#";
    if (isDashComment || isHashComment) {
      i += isHashComment ? 1 : 2;
      while (i < len && sql[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Block comments /* ... */ (MySQL executable comments lex inner SQL)
    if (ch === "/" && sql[i + 1] === "*") {
      if (dialect === "mysql") {
        const isMysqlExec = sql[i + 2] === "!";
        const isMariaExec =
          (sql[i + 2] === "M" || sql[i + 2] === "m") && sql[i + 3] === "!";
        if (isMysqlExec || isMariaExec) {
          execCommentDepth++;
          hasToken = true;
          i += isMariaExec ? 4 : 3;
          while (i < len && /[0-9]/.test(sql[i])) {
            i++;
          }
          continue;
        }
      }

      if (dialect === "postgres" || dialect === "duckdb") {
        let depth = 1;
        i += 2;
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
        if (depth !== 0) {
          ambiguousReason = "Unterminated SQL block comment.";
          break;
        }
      } else {
        const closeIdx = sql.indexOf("*/", i + 2);
        if (closeIdx === -1) {
          ambiguousReason = "Unterminated SQL block comment.";
          break;
        }
        i = closeIdx + 2;
      }
      continue;
    }

    // PostgreSQL / DuckDB escape string literals: E'...' / e'...'
    if (
      (dialect === "postgres" || dialect === "duckdb") &&
      (ch === "E" || ch === "e") &&
      sql[i + 1] === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))
    ) {
      hasToken = true;
      i += 2;
      let closed = false;
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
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
        ambiguousReason = "Unterminated SQL escape string literal.";
        break;
      }
      continue;
    }

    // PostgreSQL / DuckDB dollar-quoted string: $tag$...$tag$
    if ((dialect === "postgres" || dialect === "duckdb") && ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(
        sql.slice(i)
      );
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx < 0) {
          ambiguousReason = `Unterminated dollar-quoted string (${tag}).`;
          break;
        }
        hasToken = true;
        i = endIdx + tag.length;
        continue;
      }
    }

    // Quoted strings and identifiers
    if (ch === "'" || ch === '"' || (dialect === "mysql" && ch === "`")) {
      const quote = ch;
      const allowBackslash = dialect === "mysql" && quote !== "`";
      hasToken = true;
      i++;
      let closed = false;
      while (i < len) {
        if (allowBackslash && sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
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
        ambiguousReason = `Unterminated quoted SQL literal (${quote}).`;
        break;
      }
      continue;
    }

    if (ch === ";") {
      pushSegment(i);
      i++;
      continue;
    }

    hasToken = true;
    if (isIdentStart(ch)) {
      const startOffset = i;
      i++;
      while (i < len && isIdentContinue(sql[i])) {
        i++;
      }
      words.push({
        upper: sql.slice(startOffset, i).toUpperCase(),
        startOffset,
        endOffset: i,
      });
      continue;
    }

    i++;
  }

  if (execCommentDepth > 0 && !ambiguousReason) {
    ambiguousReason = "Unterminated MySQL executable comment.";
  }

  if (hasToken && !ambiguousReason) {
    segments.push({ start: segStart, end: len, words, hasToken });
  }

  const statements: SqlStatementSpan[] = [];
  for (const seg of segments) {
    const segAmb = detectAmbiguityInSegment(seg.words, dialect);
    if (segAmb && !ambiguousReason) {
      ambiguousReason = segAmb;
    }
    const trimmed = trimSegmentBounds(sql, seg.start, seg.end, dialect);
    if (!trimmed) continue;
    statements.push({
      startOffset: trimmed.start,
      endOffset: trimmed.end,
      startLine: offsetToLine(lineStarts, trimmed.start),
      endLine: offsetToLine(lineStarts, Math.max(trimmed.start, trimmed.end - 1)),
      text: sql.slice(trimmed.start, trimmed.end),
    });
  }

  return ambiguousReason ? { statements, ambiguousReason } : { statements };
}

export function findStatementAtOffset(
  sql: string,
  offset: number,
  dialect: SqlDialect = "duckdb"
): CursorStatementResolution {
  const parsed = findSqlStatements(sql, dialect);
  if (parsed.ambiguousReason) {
    return { kind: "ambiguous", reason: parsed.ambiguousReason };
  }
  if (parsed.statements.length === 0) {
    return { kind: "empty" };
  }

  const clamped = Math.max(0, Math.min(offset, sql.length));

  // Exact match inside statement body (including right after the statement or its semicolon).
  for (const span of parsed.statements) {
    if (clamped >= span.startOffset && clamped <= span.endOffset) {
      return { kind: "statement", span };
    }
  }

  // Cursor sits on a semicolon or trailing whitespace right after a statement on the same line.
  for (let idx = 0; idx < parsed.statements.length; idx++) {
    const span = parsed.statements[idx];
    const nextStart = parsed.statements[idx + 1]?.startOffset ?? sql.length;
    if (clamped > span.endOffset && clamped < nextStart) {
      const between = sql.slice(span.endOffset, clamped);
      if (!between.includes("\n")) {
        return { kind: "statement", span };
      }
      // Cursor is on a blank/comment line after a semicolon: prefer the next statement if one exists.
      if (idx + 1 < parsed.statements.length) {
        return { kind: "statement", span: parsed.statements[idx + 1] };
      }
      return { kind: "statement", span };
    }
  }

  // Before the first statement: return the first statement.
  return { kind: "statement", span: parsed.statements[0] };
}
