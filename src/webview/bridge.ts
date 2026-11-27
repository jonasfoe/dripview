import type { WebviewIncomingMessage } from "../shared/types";

export interface HostBridge {
  postMessage(msg: Record<string, unknown>): void;
  onMessage(handler: (msg: WebviewIncomingMessage) => void): () => void;
}

declare function acquireVsCodeApi(): {
  postMessage(msg: Record<string, unknown>): void;
  getState(): Record<string, unknown> | undefined;
  setState(state: Record<string, unknown>): void;
};

declare global {
  interface Window {
    __DRIPVIEW_BRIDGE__?: HostBridge;
  }
}

let cachedBridge: HostBridge | null = null;

export function getHostBridge(): HostBridge {
  if (cachedBridge) return cachedBridge;

  if (window.__DRIPVIEW_BRIDGE__) {
    cachedBridge = window.__DRIPVIEW_BRIDGE__;
    return cachedBridge;
  }

  const vscode = acquireVsCodeApi();
  cachedBridge = {
    postMessage(msg: Record<string, unknown>): void {
      vscode.postMessage(msg);
    },
    onMessage(handler: (msg: WebviewIncomingMessage) => void): () => void {
      const listener = (event: MessageEvent) => {
        handler(event.data as WebviewIncomingMessage);
      };
      window.addEventListener("message", listener);
      return () => window.removeEventListener("message", listener);
    },
  };
  return cachedBridge;
}
