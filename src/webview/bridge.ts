import type {
  ExtensionMessage,
  WebviewIncomingMessage,
} from "../shared/types";

export interface HostBridge {
  postMessage(msg: ExtensionMessage): void;
  onMessage(handler: (msg: WebviewIncomingMessage) => void): () => void;
}

declare function acquireVsCodeApi(): {
  postMessage(msg: ExtensionMessage): void;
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
    postMessage(msg: ExtensionMessage): void {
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
