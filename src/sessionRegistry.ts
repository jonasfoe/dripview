import * as path from "path";
import type {
  AiAttachSourceInput,
  AiAttachSourceResult,
  AiRunQueryResult,
  AiSessionContext,
} from "./aiTypes";
import type { DeepLinkTarget, SchemaInfo } from "./shared/types";

export interface SessionUriLike {
  scheme: string;
  fsPath: string;
  toString(): string;
}

export interface CompanionModeState {
  sourceFileName: string;
  sourceFilePath: string;
  sourceFileUri?: string;
  targetLabel: string;
  readOnly: boolean;
  multiStatement?: boolean;
  canToggleWrite?: boolean;
}

export interface SessionPanelLike {
  readonly visible?: boolean;
  readonly active?: boolean;
  reveal(viewColumn?: unknown, preserveFocus?: boolean): void;
}

export interface SessionTargetLike {
  applyTarget(target: DeepLinkTarget): Promise<void>;
  getSourceFilePath?(): string | undefined;
  getSourceUri?(): SessionUriLike;
  getSourceLabel?(): string;
  getEngineKind?(): "duckdb" | "native" | undefined;
  getAttachedCount?(): number;
  getProvider?(): unknown;
  getCachedSchema?(): SchemaInfo | null;
  switchEngine?(target: "duckdb" | "native"): Promise<boolean>;
  setCompanionState?(state: CompanionModeState | null): Promise<void>;
  runExternalSql?(
    sql: string,
    opts?: {
      engineOverride?: "duckdb" | "native";
      companion?: CompanionModeState;
      fileSearchPaths?: readonly string[];
      readOnly?: boolean;
      multiStatement?: boolean;
    }
  ): Promise<void>;
  promptAttachDatabase?(): Promise<void>;
  getAiContext?(opts?: {
    includeSampleRows?: boolean;
    maxSampleRows?: number;
  }): Promise<AiSessionContext>;
  aiAttachSource?(input: AiAttachSourceInput): Promise<AiAttachSourceResult>;
  aiRunQuery?(
    sql: string,
    opts?: { previewRows?: number }
  ): Promise<AiRunQueryResult>;
}

export interface RegisteredSession {
  panel: SessionPanelLike;
  session: SessionTargetLike;
  uri?: SessionUriLike;
  kind?: "panel" | "customEditor";
}

export function uriSessionKey(
  uri: SessionUriLike,
  platform = process.platform
): string {
  if (uri.scheme === "file") {
    if (platform === "win32") {
      return path.win32.resolve(uri.fsPath).toLowerCase();
    }
    return path.resolve(uri.fsPath);
  }
  return uri.toString();
}

export class SessionRegistry {
  private readonly entries = new Map<string, RegisteredSession[]>();
  private lastFocused: RegisteredSession | undefined;

  private isRegistered(entry: RegisteredSession | undefined): entry is RegisteredSession {
    if (!entry) return false;
    for (const list of this.entries.values()) {
      if (list.includes(entry)) return true;
    }
    return false;
  }

  register(uri: SessionUriLike, entry: RegisteredSession): void {
    const key = uriSessionKey(uri);
    if (!entry.uri) {
      entry.uri = uri;
    }
    const list = this.entries.get(key) ?? [];
    if (!list.includes(entry)) {
      list.push(entry);
      this.entries.set(key, list);
    }
    if (entry.panel.active === true || !this.lastFocused) {
      this.lastFocused = entry;
    }
  }

  unregister(uri: SessionUriLike, entry: RegisteredSession): void {
    const key = uriSessionKey(uri);
    const list = this.entries.get(key);
    if (!list) return;
    const filtered = list.filter((e) => e !== entry);
    if (filtered.length === 0) {
      this.entries.delete(key);
    } else {
      this.entries.set(key, filtered);
    }
    if (this.lastFocused === entry) {
      this.lastFocused = undefined;
    }
  }

  markFocused(entry: RegisteredSession): void {
    if (this.isRegistered(entry)) {
      this.lastFocused = entry;
    }
  }

  markFocusedBySession(session: SessionTargetLike): void {
    for (const list of this.entries.values()) {
      const match = list.find((e) => e.session === session);
      if (match) {
        this.lastFocused = match;
        return;
      }
    }
  }

  list(): RegisteredSession[] {
    const all: RegisteredSession[] = [];
    for (const list of this.entries.values()) {
      all.push(...list);
    }
    return all;
  }

  get(uri: SessionUriLike): RegisteredSession | undefined {
    const list = this.entries.get(uriSessionKey(uri));
    if (!list || list.length === 0) return undefined;
    const active = list.find((e) => e.panel.active === true);
    if (active) return active;
    const visible = list.find((e) => e.panel.visible === true);
    return visible ?? list[list.length - 1];
  }

  getActive(): RegisteredSession | undefined {
    if (this.isRegistered(this.lastFocused) && this.lastFocused.panel.active === true) {
      return this.lastFocused;
    }
    let firstVisible: RegisteredSession | undefined;
    let firstAny: RegisteredSession | undefined;
    for (const list of this.entries.values()) {
      for (const entry of list) {
        if (!firstAny) {
          firstAny = entry;
        }
        if (entry.panel.active === true) {
          return entry;
        }
        if (!firstVisible && entry.panel.visible === true) {
          firstVisible = entry;
        }
      }
    }
    if (
      this.isRegistered(this.lastFocused) &&
      this.lastFocused.panel.visible === true
    ) {
      return this.lastFocused;
    }
    if (firstVisible) {
      return firstVisible;
    }
    if (this.isRegistered(this.lastFocused)) {
      return this.lastFocused;
    }
    return firstAny;
  }

  size(): number {
    let count = 0;
    for (const list of this.entries.values()) {
      count += list.length;
    }
    return count;
  }
}

export const sessionRegistry = new SessionRegistry();
