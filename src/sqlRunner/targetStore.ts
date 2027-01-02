export type SqlToolsSetting = "auto" | "always" | "off";

export type SqlTargetSpec =
  | { kind: "followActive" }
  | { kind: "openTab"; sessionKey: string; label: string }
  | {
      kind: "dripdb";
      uri: string;
      name: string;
      dialect: "mysql" | "postgres";
      engine: "native" | "duckdb";
    }
  | { kind: "localFile"; fsPath: string; label: string }
  | { kind: "scratchpad" };

export interface SqlDocBinding {
  target: SqlTargetSpec;
  readOnly: boolean;
  multiStatement: boolean;
}

export const SQL_TARGETS_STORAGE_KEY = "dripview.sqlTargets.v1";

export function isWritableDuckDbPath(fsPath: string): boolean {
  return /\.(?:duckdb|ddb|db)$/i.test(fsPath.trim());
}

export interface MementoLike {
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void> | Promise<void> | void;
}

export function resolveSqlToolsEnabled(opts: {
  setting: SqlToolsSetting;
  hasConnectionProvider: boolean;
  hasExplicitBinding: boolean;
}): boolean {
  if (opts.setting === "off") return false;
  if (opts.setting === "always") return true;
  return opts.hasConnectionProvider || opts.hasExplicitBinding;
}

export function resolveSqlCodeLensEnabled(opts: {
  toolsSetting: SqlToolsSetting;
  toolsEnabled: boolean;
  codeLensSetting: SqlToolsSetting;
}): boolean {
  if (opts.toolsSetting === "off") return false;
  if (opts.codeLensSetting === "off") return false;
  if (opts.codeLensSetting === "always") return true;
  return opts.toolsEnabled;
}

export function getTargetShortLabel(
  target: SqlTargetSpec,
  resolvedActiveLabel?: string
): string {
  switch (target.kind) {
    case "followActive":
      return resolvedActiveLabel
        ? `Follow: ${resolvedActiveLabel}`
        : "Follow Active Tab";
    case "openTab":
      return target.label;
    case "dripdb":
      return target.name;
    case "localFile":
      return target.label;
    case "scratchpad":
      return "Workspace Scratchpad";
  }
}

export function getTargetEngineLabel(
  target: SqlTargetSpec,
  resolvedEngineKind?: "duckdb" | "native"
): string {
  if (target.kind === "dripdb") {
    return target.engine;
  }
  if (target.kind === "localFile" || target.kind === "scratchpad") {
    return "duckdb";
  }
  return resolvedEngineKind ?? "duckdb";
}

export function formatStatusBarText(
  target: SqlTargetSpec,
  opts?: {
    resolvedActiveLabel?: string;
    resolvedEngineKind?: "duckdb" | "native";
    readOnly?: boolean;
    multiStatement?: boolean;
  }
): string {
  const access = opts?.readOnly === false ? "RW" : "RO";
  const multi = opts?.multiStatement ? " · multi" : "";
  const label = getTargetShortLabel(target, opts?.resolvedActiveLabel);
  if (target.kind === "followActive" && !opts?.resolvedActiveLabel) {
    return `$(database) ${label} · ${access}${multi}`;
  }
  const engine = getTargetEngineLabel(target, opts?.resolvedEngineKind);
  return `$(database) ${label} · ${engine} · ${access}${multi}`;
}

export function isValidSqlTargetSpec(value: unknown): value is SqlTargetSpec {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  switch (v.kind) {
    case "followActive":
    case "scratchpad":
      return true;
    case "openTab":
      return typeof v.sessionKey === "string" && typeof v.label === "string";
    case "dripdb":
      return (
        typeof v.uri === "string" &&
        typeof v.name === "string" &&
        (v.dialect === "mysql" || v.dialect === "postgres") &&
        (v.engine === "native" || v.engine === "duckdb")
      );
    case "localFile":
      return typeof v.fsPath === "string" && typeof v.label === "string";
    default:
      return false;
  }
}

export class SqlTargetStore {
  constructor(private readonly workspaceState: MementoLike) {}

  private loadAllBindings(): Record<string, SqlDocBinding> {
    const raw = this.workspaceState.get<unknown>(SQL_TARGETS_STORAGE_KEY);
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, SqlDocBinding> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (isValidSqlTargetSpec(v)) {
        // Backward-compatible with Phase 1 entries storing raw SqlTargetSpec.
        out[k] = { target: v, readOnly: true, multiStatement: false };
      } else if (v && typeof v === "object") {
        const rec = v as Record<string, unknown>;
        if (isValidSqlTargetSpec(rec.target)) {
          out[k] = {
            target: rec.target,
            readOnly: rec.readOnly !== false,
            multiStatement: Boolean(rec.multiStatement),
          };
        }
      }
    }
    return out;
  }

  getBinding(docKey: string): SqlDocBinding {
    return (
      this.loadAllBindings()[docKey] ?? {
        target: { kind: "followActive" },
        readOnly: true,
        multiStatement: false,
      }
    );
  }

  get(docKey: string): SqlTargetSpec {
    return this.getBinding(docKey).target;
  }

  hasExplicitBinding(docKey: string): boolean {
    return this.loadAllBindings()[docKey] !== undefined;
  }

  hasAnyBinding(): boolean {
    return Object.keys(this.loadAllBindings()).length > 0;
  }

  async setBinding(docKey: string, binding: SqlDocBinding): Promise<void> {
    const all = this.loadAllBindings();
    all[docKey] = {
      target: binding.target,
      readOnly: binding.readOnly !== false,
      multiStatement: Boolean(binding.multiStatement),
    };
    await this.workspaceState.update(SQL_TARGETS_STORAGE_KEY, all);
  }

  async set(docKey: string, target: SqlTargetSpec): Promise<void> {
    const prev = this.getBinding(docKey);
    const keepReadWrite =
      !prev.readOnly &&
      ((target.kind === "dripdb" &&
        prev.target.kind === "dripdb" &&
        prev.target.uri === target.uri) ||
        (target.kind === "localFile" &&
          prev.target.kind === "localFile" &&
          prev.target.fsPath === target.fsPath));
    await this.setBinding(docKey, {
      target,
      readOnly: !keepReadWrite,
      multiStatement: prev.multiStatement,
    });
  }

  async clear(docKey: string): Promise<void> {
    const all = this.loadAllBindings();
    if (!(docKey in all)) return;
    delete all[docKey];
    await this.workspaceState.update(SQL_TARGETS_STORAGE_KEY, all);
  }
}
