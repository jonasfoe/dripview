export const SCRATCHPAD_URI_SCHEME = "dripview-scratchpad";

export function createScratchpadUriString(index: number): string {
  const safeIndex = Number.isFinite(index) && index >= 1 ? Math.floor(index) : 1;
  return `${SCRATCHPAD_URI_SCHEME}://session/${safeIndex}`;
}

export function isScratchpadUri(raw: string): boolean {
  return /^dripview-scratchpad:\/\//i.test(raw.trim());
}

export function formatScratchpadLabel(
  rawOrUri: string | { path?: string; toString(): string }
): string {
  const candidate =
    typeof rawOrUri === "string"
      ? rawOrUri
      : rawOrUri.path && rawOrUri.path.length > 0
        ? rawOrUri.path
        : rawOrUri.toString();
  const trimmed = candidate.trim();
  if (/sql-workspace$/i.test(trimmed)) {
    return "SQL Scratchpad";
  }
  const match = /(\d+)$/.exec(trimmed);
  const index = match ? Number.parseInt(match[1], 10) : 1;
  return index > 1 ? `SQL Scratchpad ${index}` : "SQL Scratchpad";
}

function stripLeadingSqlComments(sql: string): string {
  let rest = sql;
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("--")) {
      const nl = rest.indexOf("\n");
      if (nl === -1) return "";
      rest = rest.slice(nl + 1);
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      if (end === -1) return "";
      rest = rest.slice(end + 2);
      continue;
    }
    return rest;
  }
}

export function isSchemaMutatingSql(sql: string): boolean {
  const body = stripLeadingSqlComments(sql);
  return /^(?:CREATE|DROP|ALTER|ATTACH|DETACH)\b/i.test(body);
}
