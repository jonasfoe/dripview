import type { HighlightSearch } from "./types";

export type FieldPathSegment =
  | { kind: "array" }
  | { kind: "key"; name: string };

export interface CellInspectOptions {
  fieldPath?: string;
  search?: HighlightSearch;
}

export interface CellInspectResult {
  isJson: boolean;
  html: string;
  fieldMatchCount: number;
  searchMatchCount: number;
}

const MAX_SEARCH_HIGHLIGHTS = 500;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Parse a `dripgrep` unified `field_path` string (`.name` and `[]` primitives)
 * into structured path segments.
 */
export function parseFieldPath(fieldPath: string): FieldPathSegment[] {
  const segments: FieldPathSegment[] = [];
  let i = 0;
  const len = fieldPath.length;

  while (i < len) {
    if (fieldPath[i] === ".") {
      i++;
      continue;
    }
    if (fieldPath.startsWith("[]", i)) {
      segments.push({ kind: "array" });
      i += 2;
      if (fieldPath[i] === ".") {
        i++;
      }
      continue;
    }

    let end = i;
    while (
      end < len &&
      fieldPath[end] !== "." &&
      !fieldPath.startsWith("[]", end)
    ) {
      end++;
    }
    if (end > i) {
      segments.push({ kind: "key", name: fieldPath.slice(i, end) });
    }
    i = end;
    if (fieldPath[i] === ".") {
      i++;
    }
  }

  return segments;
}

function pathsMatch(
  current: readonly FieldPathSegment[],
  target: readonly FieldPathSegment[]
): boolean {
  if (current.length !== target.length) return false;
  for (let i = 0; i < current.length; i++) {
    const a = current[i];
    const b = target[i];
    if (a.kind !== b.kind) return false;
    if (a.kind === "key" && b.kind === "key" && a.name !== b.name) {
      return false;
    }
  }
  return true;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileSearchRegex(search?: HighlightSearch): RegExp | null {
  if (!search?.pattern) return null;
  const flags = search.caseSensitive ? "g" : "gi";
  if (search.isRegex) {
    try {
      return new RegExp(search.pattern, flags);
    } catch {
      // Fall back to literal matching if pattern uses regex syntax unsupported by JS RegExp.
    }
  }
  return new RegExp(escapeRegexLiteral(search.pattern), flags);
}

interface HighlightState {
  regex: RegExp | null;
  targetSegments: FieldPathSegment[];
  fieldMatchCount: number;
  searchMatchCount: number;
  primaryClaimed: boolean;
}

function highlightTextFragment(
  text: string,
  state: HighlightState,
  allowSearch: boolean
): string {
  if (!allowSearch || !state.regex || state.searchMatchCount >= MAX_SEARCH_HIGHLIGHTS) {
    return escapeHtml(text);
  }

  const re = state.regex;
  re.lastIndex = 0;
  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;

  while (
    (match = re.exec(text)) !== null &&
    state.searchMatchCount < MAX_SEARCH_HIGHLIGHTS
  ) {
    if (match[0].length === 0) {
      if (re.lastIndex >= text.length) break;
      re.lastIndex++;
      continue;
    }
    if (match.index > last) {
      out += escapeHtml(text.slice(last, match.index));
    }
    const primaryAttr = !state.primaryClaimed ? ' data-primary-hit="true"' : "";
    if (!state.primaryClaimed) {
      state.primaryClaimed = true;
    }
    state.searchMatchCount++;
    out += `<mark class="inspect-search-hit"${primaryAttr}>${escapeHtml(match[0])}</mark>`;
    last = match.index + match[0].length;
  }

  if (last < text.length) {
    out += escapeHtml(text.slice(last));
  }
  return out;
}

function renderJsonScalar(
  value: unknown,
  state: HighlightState,
  allowSearch: boolean
): string {
  if (typeof value === "string") {
    const jsonQuoted = JSON.stringify(value);
    const inner = jsonQuoted.slice(1, -1);
    return `&quot;${highlightTextFragment(inner, state, allowSearch)}&quot;`;
  }
  const literal =
    value === null
      ? "null"
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : JSON.stringify(value) ?? "null";
  return highlightTextFragment(literal, state, allowSearch);
}

function renderJsonNode(
  value: unknown,
  depth: number,
  currentPath: FieldPathSegment[],
  insideMatchedField: boolean,
  state: HighlightState,
  propertyKeyPrefixHtml?: string
): string {
  const isTargetNode =
    state.targetSegments.length > 0 &&
    pathsMatch(currentPath, state.targetSegments);
  if (isTargetNode) {
    state.fieldMatchCount++;
  }
  const activeFieldMatch = insideMatchedField || isTargetNode;
  const allowSearchHere =
    state.targetSegments.length === 0 || activeFieldMatch;

  let bodyHtml: string;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      bodyHtml = `${propertyKeyPrefixHtml ?? ""}[]`;
    } else {
      const childIndent = "  ".repeat(depth + 1);
      const closingIndent = "  ".repeat(depth);
      const nextPath = [...currentPath, { kind: "array" } as const];
      const items = value.map((item) => {
        return (
          childIndent +
          renderJsonNode(item, depth + 1, nextPath, activeFieldMatch, state)
        );
      });
      bodyHtml = `${propertyKeyPrefixHtml ?? ""}[\n${items.join(",\n")}\n${closingIndent}]`;
    }
  } else if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      bodyHtml = `${propertyKeyPrefixHtml ?? ""}{}`;
    } else {
      const childIndent = "  ".repeat(depth + 1);
      const closingIndent = "  ".repeat(depth);
      const lines = entries.map(([k, v]) => {
        const keyLiteral = escapeHtml(JSON.stringify(k));
        const keyPrefix = `${keyLiteral}: `;
        const nextPath = [...currentPath, { kind: "key", name: k } as const];
        return (
          childIndent +
          renderJsonNode(
            v,
            depth + 1,
            nextPath,
            activeFieldMatch,
            state,
            keyPrefix
          )
        );
      });
      bodyHtml = `${propertyKeyPrefixHtml ?? ""}{\n${lines.join(",\n")}\n${closingIndent}}`;
    }
  } else {
    bodyHtml = `${propertyKeyPrefixHtml ?? ""}${renderJsonScalar(value, state, allowSearchHere)}`;
  }

  if (isTargetNode) {
    return `<span class="inspect-field-hit">${bodyHtml}</span>`;
  }
  return bodyHtml;
}

/**
 * Format a cell value as pretty-printed JSON (when valid JSON object/array) or
 * plain text, highlighting any matching nested `fieldPath` and `search` term.
 */
export function renderCellInspectHtml(
  rawValue: string | null,
  opts?: CellInspectOptions
): CellInspectResult {
  if (rawValue === null) {
    return {
      isJson: false,
      html: "NULL",
      fieldMatchCount: 0,
      searchMatchCount: 0,
    };
  }

  const trimmed = rawValue.trim();
  const targetSegments = opts?.fieldPath
    ? parseFieldPath(opts.fieldPath)
    : [];
  const regex = compileSearchRegex(opts?.search);

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        const state: HighlightState = {
          regex,
          targetSegments,
          fieldMatchCount: 0,
          searchMatchCount: 0,
          primaryClaimed: false,
        };
        let html = renderJsonNode(parsed, 0, [], false, state);

        // If a target fieldPath didn't match any node in this cell, fall back to
        // highlighting the search pattern across the entire JSON payload.
        if (targetSegments.length > 0 && state.fieldMatchCount === 0 && regex) {
          const fallbackState: HighlightState = {
            regex,
            targetSegments: [],
            fieldMatchCount: 0,
            searchMatchCount: 0,
            primaryClaimed: false,
          };
          html = renderJsonNode(parsed, 0, [], false, fallbackState);
          return {
            isJson: true,
            html,
            fieldMatchCount: 0,
            searchMatchCount: fallbackState.searchMatchCount,
          };
        }

        if (state.fieldMatchCount > 0 && !state.primaryClaimed) {
          html = html.replace(
            '<span class="inspect-field-hit">',
            '<span class="inspect-field-hit" data-primary-hit="true">'
          );
        }

        return {
          isJson: true,
          html,
          fieldMatchCount: state.fieldMatchCount,
          searchMatchCount: state.searchMatchCount,
        };
      }
    } catch {
      // Not valid JSON; fall through to plain text.
    }
  }

  const plainState: HighlightState = {
    regex,
    targetSegments: [],
    fieldMatchCount: 0,
    searchMatchCount: 0,
    primaryClaimed: false,
  };
  return {
    isJson: false,
    html: highlightTextFragment(rawValue, plainState, true),
    fieldMatchCount: 0,
    searchMatchCount: plainState.searchMatchCount,
  };
}
