import type {
  ExtensionMessage,
  WebviewIncomingMessage,
} from "../shared/types";
import type { HostBridge } from "../webview/bridge";
import { DuckDBWasmProvider } from "./duckdbWasmProvider";
import {
  WEB_HOST_CHANNEL,
  base64ToBytes,
  bytesToBase64,
  isWebHostToRuntimeMsg,
  type WebRuntimeToHostMsg,
} from "./protocol";
import { WebSessionController } from "./webSession";

declare function acquireVsCodeApi(): {
  postMessage(msg: WebRuntimeToHostMsg): void;
  getState(): Record<string, unknown> | undefined;
  setState(state: Record<string, unknown>): void;
};

declare global {
  interface Window {
    __DRIPVIEW_BRIDGE__?: HostBridge;
  }
}

(function bootDripViewWebRuntime() {
  const vscode = acquireVsCodeApi();
  const wasmUrl = document.body.dataset.wasmUrl ?? "";
  const workerUrl = document.body.dataset.workerUrl ?? "";

  const showBootLoading = (): void => {
    const loadingEl = document.getElementById("loading");
    if (loadingEl) {
      loadingEl.style.display = "flex";
    }
  };
  showBootLoading();

  const uiListeners = new Set<(msg: WebviewIncomingMessage) => void>();
  const pendingToUi: WebviewIncomingMessage[] = [];

  const postToUi = (msg: WebviewIncomingMessage): void => {
    if (uiListeners.size === 0) {
      pendingToUi.push(msg);
      return;
    }
    for (const cb of [...uiListeners]) {
      cb(msg);
    }
  };

  const postToHost = (msg: WebRuntimeToHostMsg): void => {
    vscode.postMessage(msg);
  };

  const session = new WebSessionController({
    postToUi,
    hostActions: {
      requestReload: () =>
        postToHost({ channel: WEB_HOST_CHANNEL, type: "requestReload" }),
      requestAttachFile: () =>
        postToHost({ channel: WEB_HOST_CHANNEL, type: "requestAttachFile" }),
      saveExport: (format, defaultFileName, bytes) =>
        postToHost({
          channel: WEB_HOST_CHANNEL,
          type: "saveExport",
          format,
          defaultFileName,
          bytesBase64: bytesToBase64(bytes),
        }),
      writeClipboard: (text) =>
        postToHost({
          channel: WEB_HOST_CHANNEL,
          type: "writeClipboard",
          text,
        }),
      saveHistory: (history) =>
        postToHost({
          channel: WEB_HOST_CHANNEL,
          type: "saveHistory",
          history,
        }),
      notify: (level, message) =>
        postToHost({
          channel: WEB_HOST_CHANNEL,
          type: "notify",
          level,
          message,
        }),
    },
    createProvider: (init) =>
      new DuckDBWasmProvider({
        fileName: init.fileName,
        filePath: init.filePath,
        bytes: init.bytes,
        assets: { wasmUrl, workerUrl },
      }),
  });

  window.__DRIPVIEW_BRIDGE__ = {
    postMessage(msg: ExtensionMessage): void {
      void session.handleUiMessage(msg);
    },
    onMessage(handler: (msg: WebviewIncomingMessage) => void): () => void {
      uiListeners.add(handler);
      if (pendingToUi.length > 0) {
        const queued = pendingToUi.splice(0, pendingToUi.length);
        for (const q of queued) {
          handler(q);
        }
      }
      return () => uiListeners.delete(handler);
    },
  };

  window.addEventListener("message", (event: MessageEvent) => {
    const data = event.data;
    if (!isWebHostToRuntimeMsg(data)) return;
    switch (data.type) {
      case "initFile":
        showBootLoading();
        void session.initFile({
          fileName: data.fileName,
          filePath: data.filePath,
          bytes: base64ToBytes(data.bytesBase64),
          settings: data.settings,
          history: data.history,
          defaultPageSize: data.defaultPageSize,
          maxQueryRows: data.maxQueryRows,
        });
        break;
      case "reloadFile":
        void session.reloadFile(
          data.fileName,
          base64ToBytes(data.bytesBase64)
        );
        break;
      case "attachFileData":
        void session.attachFileData(
          data.fileName,
          base64ToBytes(data.bytesBase64)
        );
        break;
      case "exportResult":
        session.handleExportResult({
          ok: data.ok,
          path: data.path,
          cancelled: data.cancelled,
          error: data.error,
        });
        break;
      case "settingsUpdated":
        session.handleSettingsUpdated(
          data.settings,
          data.defaultPageSize,
          data.maxQueryRows
        );
        break;
      case "hostError":
        session.handleHostError(data.message);
        break;
    }
  });

  window.addEventListener("beforeunload", () => {
    session.dispose();
  });

  postToHost({ channel: WEB_HOST_CHANNEL, type: "webHostReady" });
})();
