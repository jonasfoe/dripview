import * as path from "path";

export const SQL_COMPANION_URI_SCHEME = "dripview-sql";
export const SQL_WORKSPACE_SCRATCHPAD_URI =
  "dripview-scratchpad://session/sql-workspace";

export type ParsedCompanionUri =
  | { kind: "file"; fsPath: string; label: string }
  | { kind: "tab"; sessionKey: string; label: string }
  | {
      kind: "remote";
      dripDbUri: string;
      engine: "native" | "duckdb";
      label: string;
    };

export interface CompanionUriLike {
  scheme: string;
  authority?: string;
  path?: string;
  query?: string;
  toString(skipEncoding?: boolean): string;
}

export function createFileCompanionUri(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return `${SQL_COMPANION_URI_SCHEME}://file/${encodeURIComponent(resolved)}`;
}

export function createTabCompanionUri(
  sessionKey: string,
  label: string
): string {
  const params = new URLSearchParams();
  if (label) {
    params.set("label", label);
  }
  const qs = params.toString();
  return `${SQL_COMPANION_URI_SCHEME}://tab/${encodeURIComponent(sessionKey)}${qs ? `?${qs}` : ""}`;
}

export function createRemoteCompanionUri(
  dripDbUri: string,
  engine: "native" | "duckdb",
  label: string
): string {
  const params = new URLSearchParams();
  params.set("engine", engine);
  if (label) {
    params.set("label", label);
  }
  return `${SQL_COMPANION_URI_SCHEME}://remote/${encodeURIComponent(dripDbUri)}?${params.toString()}`;
}

export function isCompanionUri(
  rawOrUri: string | CompanionUriLike
): boolean {
  if (typeof rawOrUri === "string") {
    return /^dripview-sql:\/\//i.test(rawOrUri.trim());
  }
  return rawOrUri.scheme.toLowerCase() === SQL_COMPANION_URI_SCHEME;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseCompanionUri(
  rawOrUri: string | CompanionUriLike
): ParsedCompanionUri | null {
  let scheme: string;
  let authority: string;
  let rawPath: string;
  let rawQuery: string;

  if (typeof rawOrUri === "string") {
    const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(
      rawOrUri.trim()
    );
    if (!match) return null;
    scheme = match[1];
    authority = match[2];
    rawPath = match[3] ?? "";
    rawQuery = match[4] ?? "";
  } else {
    scheme = rawOrUri.scheme;
    authority = rawOrUri.authority ?? "";
    rawPath = rawOrUri.path ?? "";
    rawQuery = rawOrUri.query ?? "";
    if (!authority && !rawPath) {
      const parsed = parseCompanionUri(rawOrUri.toString(true));
      return parsed;
    }
  }

  if (scheme.toLowerCase() !== SQL_COMPANION_URI_SCHEME) {
    return null;
  }

  const kind = authority.toLowerCase();
  const payload = safeDecode(rawPath.replace(/^\/+/, ""));
  const params = new URLSearchParams(rawQuery);
  if (!payload) return null;

  if (kind === "file") {
    const base = path.basename(payload) || payload;
    return {
      kind: "file",
      fsPath: payload,
      label: params.get("label") || base,
    };
  }

  if (kind === "tab") {
    return {
      kind: "tab",
      sessionKey: payload,
      label: params.get("label") || path.basename(payload) || payload,
    };
  }

  if (kind === "remote") {
    const rawEngine = params.get("engine");
    const engine: "native" | "duckdb" =
      rawEngine === "duckdb" ? "duckdb" : "native";
    return {
      kind: "remote",
      dripDbUri: payload,
      engine,
      label: params.get("label") || payload,
    };
  }

  return null;
}

export function formatCompanionTabLabel(
  parsed: ParsedCompanionUri
): string {
  if (parsed.kind === "remote") {
    return parsed.engine === "native"
      ? `${parsed.label} (native)`
      : `${parsed.label} (DuckDB)`;
  }
  return parsed.label;
}
