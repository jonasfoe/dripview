import type * as duckdb from "@duckdb/duckdb-wasm/browser-blocking";
import {
  DEFAULT_VIEWER_SETTINGS,
  PAGE_SIZE,
  MAX_QUERY_ROWS,
} from "../shared/types";
import {
  parseRemoteDatasetUri,
  resolveBrowserRemoteUrl,
} from "../remoteDatasetUri";
import {
  DuckDBWasmProvider,
  WEB_MAX_FILE_BYTES,
} from "../web/duckdbWasmProvider";
import { instantiateWasmFromUrl } from "../web/wasmRuntime";
import { WebSessionController } from "../web/webSession";
import type {
  PlaygroundToWorkerMessage,
  WorkerToPlaygroundMessage,
} from "./protocol";

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let wasmUrl = "./wasm/duckdb-eh.wasm";
let sharedDbPromise: Promise<duckdb.DuckDBBindings> | null = null;

function post(
  msg: WorkerToPlaygroundMessage,
  transfer?: Transferable[]
): void {
  if (transfer && transfer.length > 0) {
    ctx.postMessage(msg, transfer);
  } else {
    ctx.postMessage(msg);
  }
}

function getSharedDb(): Promise<duckdb.DuckDBBindings> {
  if (!sharedDbPromise) {
    sharedDbPromise = instantiateWasmFromUrl(wasmUrl)
      .then((db) => {
        post({ kind: "wasmReady" });
        return db;
      })
      .catch((err) => {
        sharedDbPromise = null;
        throw err;
      });
  }
  return sharedDbPromise;
}

function exceedsByteLimit(
  bytes: Uint8Array,
  fileName?: string,
  emitFileError = false
): boolean {
  if (bytes.byteLength <= WEB_MAX_FILE_BYTES) {
    return false;
  }
  const mb = Math.round(bytes.byteLength / (1024 * 1024));
  const limitMb = Math.round(WEB_MAX_FILE_BYTES / (1024 * 1024));
  const message = `This file is ${mb} MiB, which exceeds the in-browser ${limitMb} MiB DuckDB-Wasm memory limit. Open it in DripView Desktop for streaming access.`;
  session.handleHostError(message);
  if (emitFileError) {
    post({
      kind: "fileError",
      message,
      ...(fileName ? { fileName } : {}),
    });
  }
  return true;
}

const session = new WebSessionController({
  postToUi(msg) {
    post({ kind: "uiMessage", msg });
  },
  hostActions: {
    requestReload() {
      post({ kind: "requestReload" });
    },
    requestAttachFile() {
      post({ kind: "requestAttachFile" });
    },
    saveExport(format, defaultFileName, bytes) {
      const transferable = new Uint8Array(bytes.byteLength);
      transferable.set(bytes);
      post(
        {
          kind: "saveExport",
          format,
          defaultFileName,
          bytes: transferable,
        },
        [transferable.buffer]
      );
      session.handleExportResult({ ok: true, path: defaultFileName });
    },
    saveImage(defaultFileName, mime, bytes) {
      const transferable = new Uint8Array(bytes.byteLength);
      transferable.set(bytes);
      post(
        {
          kind: "saveImage",
          defaultFileName,
          mime,
          bytes: transferable,
        },
        [transferable.buffer]
      );
    },
    writeClipboard(text) {
      post({ kind: "writeClipboard", text });
    },
    saveHistory(history) {
      post({ kind: "saveHistory", history });
    },
    notify(level, message) {
      post({ kind: "notify", level, message });
    },
    onFileOpened(fileName, tables) {
      post({ kind: "fileOpened", fileName, tables });
    },
    onFileError(message, fileName) {
      post({
        kind: "fileError",
        message,
        ...(fileName ? { fileName } : {}),
      });
    },
  },
  createProvider(init) {
    return new DuckDBWasmProvider({
      fileName: init.fileName,
      filePath: init.filePath,
      bytes: init.bytes,
      remoteUrl: init.remoteUrl,
      scratchpad: init.scratchpad,
      getSharedDb,
    });
  },
});

ctx.addEventListener(
  "message",
  (event: MessageEvent<PlaygroundToWorkerMessage>) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;

    switch (data.kind) {
      case "initWasm":
        wasmUrl = data.wasmUrl;
        void getSharedDb().catch((err) => {
          const message = `Failed to initialize DuckDB-Wasm: ${err instanceof Error ? err.message : String(err)}`;
          session.handleHostError(message);
          post({ kind: "fileError", message });
        });
        break;
      case "openFile":
        if (exceedsByteLimit(data.bytes, data.fileName, true)) return;
        void session.initFile({
          fileName: data.fileName,
          filePath: data.fileName,
          initialTable: data.initialTable,
          bytes: data.bytes,
          settings: DEFAULT_VIEWER_SETTINGS,
          history: data.history,
          defaultPageSize: PAGE_SIZE,
          maxQueryRows: MAX_QUERY_ROWS,
        });
        break;
      case "openRemoteUrl": {
        let parsed;
        try {
          parsed = parseRemoteDatasetUri(data.rawUri);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          session.handleHostError(message);
          post({ kind: "fileError", message, fileName: data.rawUri });
          return;
        }
        const resolved = resolveBrowserRemoteUrl(parsed);
        if (!resolved.ok) {
          session.handleHostError(resolved.reason);
          post({
            kind: "fileError",
            message: resolved.reason,
            fileName: data.rawUri,
          });
          return;
        }
        void session.initFile({
          fileName: resolved.fileName,
          filePath: parsed.normalizedUri,
          displayLabel: parsed.displayLabel,
          initialTable: data.initialTable,
          remoteUrl: resolved.url,
          settings: DEFAULT_VIEWER_SETTINGS,
          history: data.history,
          defaultPageSize: PAGE_SIZE,
          maxQueryRows: MAX_QUERY_ROWS,
        });
        break;
      }
      case "attachFile":
        if (exceedsByteLimit(data.bytes)) return;
        void session.attachFileData(data.fileName, data.bytes);
        break;
      case "attachRemoteUrl": {
        let parsed;
        try {
          parsed = parseRemoteDatasetUri(data.rawUri);
        } catch (err) {
          session.handleHostError(
            err instanceof Error ? err.message : String(err)
          );
          return;
        }
        const resolved = resolveBrowserRemoteUrl(parsed);
        if (!resolved.ok) {
          session.handleHostError(resolved.reason);
          return;
        }
        void session.attachRemoteUrl(
          resolved.fileName,
          resolved.url,
          parsed.displayLabel
        );
        break;
      }
      case "reloadFile":
        if (exceedsByteLimit(data.bytes)) return;
        void session.reloadFile(data.fileName, data.bytes);
        break;
      case "uiMessage":
        void session.handleUiMessage(data.msg);
        break;
    }
  }
);
