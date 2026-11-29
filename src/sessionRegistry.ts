import * as path from "path";
import type { DeepLinkTarget } from "./shared/types";

export interface SessionUriLike {
  scheme: string;
  fsPath: string;
  toString(): string;
}

export interface SessionPanelLike {
  readonly visible?: boolean;
  readonly active?: boolean;
  reveal(): void;
}

export interface SessionTargetLike {
  applyTarget(target: DeepLinkTarget): Promise<void>;
  promptAttachDatabase?(): Promise<void>;
}

export interface RegisteredSession {
  panel: SessionPanelLike;
  session: SessionTargetLike;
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

  register(uri: SessionUriLike, entry: RegisteredSession): void {
    const key = uriSessionKey(uri);
    const list = this.entries.get(key) ?? [];
    if (!list.includes(entry)) {
      list.push(entry);
      this.entries.set(key, list);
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
    let firstVisible: RegisteredSession | undefined;
    for (const list of this.entries.values()) {
      for (const entry of list) {
        if (entry.panel.active === true) {
          return entry;
        }
        if (!firstVisible && entry.panel.visible === true) {
          firstVisible = entry;
        }
      }
    }
    return firstVisible;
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
