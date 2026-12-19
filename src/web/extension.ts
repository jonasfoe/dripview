import * as vscode from "vscode";
import {
  DEFAULT_VIEWER_SETTINGS,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  normalizeMaxAutoColWidth,
  normalizePageSize,
  type ViewerSettings,
} from "../shared/types";
import { getNonce, renderViewerDocumentHtml } from "../viewerMarkup";
import {
  WEB_HOST_CHANNEL,
  WEB_MAX_FILE_BYTES,
  WEB_SUPPORTED_EXTENSIONS,
  base64ToBytes,
  bytesToBase64,
  type WebHostToRuntimeMsg,
  type WebRuntimeToHostMsg,
} from "./protocol";

const HISTORY_KEY = "dripview.queryHistory";
const DATA_VIEWER_VIEW_TYPE = "dripview.dataViewer";
const TEXT_VIEWER_VIEW_TYPE = "dripview.textDataViewer";

function getUriBaseName(uri: vscode.Uri): string {
  const raw = uri.path || uri.toString();
  const idx = raw.lastIndexOf("/");
  return idx >= 0 ? decodeURIComponent(raw.slice(idx + 1)) : raw;
}

function readViewerSettings(): {
  settings: ViewerSettings;
  defaultPageSize: number;
  maxQueryRows: number;
} {
  const cfg = vscode.workspace.getConfiguration("dripview");
  return {
    settings: {
      semanticTypeColoring: cfg.get<boolean>(
        "semanticTypeColoring",
        DEFAULT_VIEWER_SETTINGS.semanticTypeColoring
      ),
      columnHoverHighlight: cfg.get<boolean>(
        "columnHoverHighlight",
        DEFAULT_VIEWER_SETTINGS.columnHoverHighlight
      ),
      maxAutoColumnWidth: normalizeMaxAutoColWidth(
        cfg.get<number>(
          "maxAutoColumnWidth",
          DEFAULT_VIEWER_SETTINGS.maxAutoColumnWidth
        )
      ),
    },
    defaultPageSize: normalizePageSize(
      cfg.get<number>("defaultPageSize", PAGE_SIZE)
    ),
    maxQueryRows: cfg.get<number>("maxQueryRows", MAX_QUERY_ROWS),
  };
}

class DripViewWebDocument implements vscode.CustomDocument {
  constructor(public readonly uri: vscode.Uri) {}
  dispose(): void {}
}

class DripViewWebEditorProvider
  implements vscode.CustomReadonlyEditorProvider<DripViewWebDocument>
{
  constructor(private readonly context: vscode.ExtensionContext) {}

  openCustomDocument(uri: vscode.Uri): DripViewWebDocument {
    return new DripViewWebDocument(uri);
  }

  async resolveCustomEditor(
    document: DripViewWebDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    const wv = webviewPanel.webview;
    const extUri = this.context.extensionUri;

    wv.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(extUri, "dist"),
        vscode.Uri.joinPath(extUri, "src", "webview"),
      ],
    };

    const styleUri = wv.asWebviewUri(
      vscode.Uri.joinPath(extUri, "src", "webview", "style.css")
    );
    const runtimeUri = wv.asWebviewUri(
      vscode.Uri.joinPath(extUri, "dist", "web", "runtime.js")
    );
    const scriptUri = wv.asWebviewUri(
      vscode.Uri.joinPath(extUri, "dist", "webview.js")
    );
    const editorUri = wv.asWebviewUri(
      vscode.Uri.joinPath(extUri, "dist", "editor.js")
    );
    const wasmUri = wv.asWebviewUri(
      vscode.Uri.joinPath(extUri, "dist", "web", "wasm", "duckdb-eh.wasm")
    );
    const workerUri = wv.asWebviewUri(
      vscode.Uri.joinPath(
        extUri,
        "dist",
        "web",
        "wasm",
        "duckdb-browser-eh.worker.js"
      )
    );

    const fileName = getUriBaseName(document.uri);
    const nonce = getNonce();
    const modKey =
      typeof navigator !== "undefined" && navigator.userAgent.includes("Mac")
        ? "Cmd"
        : "Ctrl";

    const csp = [
      "default-src 'none'",
      `style-src ${wv.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}' 'wasm-unsafe-eval'`,
      `connect-src ${wv.cspSource} blob: https://extensions.duckdb.org`,
      "worker-src blob:",
    ].join("; ");

    const post = (msg: WebHostToRuntimeMsg): void => {
      void wv.postMessage(msg);
    };

    const readBytesWithGuard = async (uri: vscode.Uri): Promise<Uint8Array | null> => {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > WEB_MAX_FILE_BYTES) {
        const mb = Math.round(stat.size / (1024 * 1024));
        const limitMb = Math.round(WEB_MAX_FILE_BYTES / (1024 * 1024));
        post({
          channel: WEB_HOST_CHANNEL,
          type: "hostError",
          message: `This file is ${mb} MiB, which exceeds DripView Web's ${limitMb} MiB in-browser memory limit. Open it in DripView Desktop for streaming access.`,
        });
        return null;
      }
      return vscode.workspace.fs.readFile(uri);
    };

    let initStarted = false;
    const msgSub = wv.onDidReceiveMessage(async (raw: unknown) => {
      if (
        typeof raw !== "object" ||
        raw === null ||
        (raw as { channel?: unknown }).channel !== WEB_HOST_CHANNEL
      ) {
        return;
      }
      const msg = raw as WebRuntimeToHostMsg;
      switch (msg.type) {
        case "webHostReady": {
          if (initStarted) return;
          initStarted = true;
          try {
            const bytes = await readBytesWithGuard(document.uri);
            if (!bytes) return;
            const cfg = readViewerSettings();
            const history = this.context.globalState.get<string[]>(
              HISTORY_KEY,
              []
            );
            post({
              channel: WEB_HOST_CHANNEL,
              type: "initFile",
              fileName,
              filePath: document.uri.toString(true),
              bytesBase64: bytesToBase64(bytes),
              settings: cfg.settings,
              history,
              defaultPageSize: cfg.defaultPageSize,
              maxQueryRows: cfg.maxQueryRows,
            });
          } catch (err) {
            post({
              channel: WEB_HOST_CHANNEL,
              type: "hostError",
              message: err instanceof Error ? err.message : String(err),
            });
          }
          break;
        }
        case "requestReload": {
          try {
            const bytes = await readBytesWithGuard(document.uri);
            if (!bytes) return;
            post({
              channel: WEB_HOST_CHANNEL,
              type: "reloadFile",
              fileName,
              bytesBase64: bytesToBase64(bytes),
            });
          } catch (err) {
            post({
              channel: WEB_HOST_CHANNEL,
              type: "hostError",
              message: err instanceof Error ? err.message : String(err),
            });
          }
          break;
        }
        case "requestAttachFile": {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
            filters: {
              "Web-Supported Data Files": [...WEB_SUPPORTED_EXTENSIONS],
            },
          });
          if (!picked || picked.length === 0) return;
          try {
            const target = picked[0];
            const bytes = await readBytesWithGuard(target);
            if (!bytes) return;
            post({
              channel: WEB_HOST_CHANNEL,
              type: "attachFileData",
              fileName: getUriBaseName(target),
              bytesBase64: bytesToBase64(bytes),
            });
          } catch (err) {
            post({
              channel: WEB_HOST_CHANNEL,
              type: "hostError",
              message: err instanceof Error ? err.message : String(err),
            });
          }
          break;
        }
        case "saveExport": {
          const filterLabel =
            msg.format === "csv"
              ? "CSV Files"
              : msg.format === "parquet"
                ? "Parquet Files"
                : "JSON Files";
          const parentDir = vscode.Uri.joinPath(document.uri, "..");
          const saveUri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.joinPath(parentDir, msg.defaultFileName),
            filters: { [filterLabel]: [msg.format] },
          });
          if (!saveUri) {
            post({
              channel: WEB_HOST_CHANNEL,
              type: "exportResult",
              ok: false,
              cancelled: true,
            });
            return;
          }
          try {
            const bytes = base64ToBytes(msg.bytesBase64);
            await vscode.workspace.fs.writeFile(saveUri, bytes);
            post({
              channel: WEB_HOST_CHANNEL,
              type: "exportResult",
              ok: true,
              path: saveUri.toString(true),
            });
          } catch (err) {
            post({
              channel: WEB_HOST_CHANNEL,
              type: "exportResult",
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          break;
        }
        case "writeClipboard":
          await vscode.env.clipboard.writeText(msg.text);
          break;
        case "saveHistory":
          await this.context.globalState.update(HISTORY_KEY, msg.history);
          break;
        case "notify":
          if (msg.level === "error") {
            void vscode.window.showErrorMessage(msg.message);
          } else if (msg.level === "warn") {
            void vscode.window.showWarningMessage(msg.message);
          } else {
            void vscode.window.showInformationMessage(msg.message);
          }
          break;
      }
    });

    const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("dripview")) return;
      const cfg = readViewerSettings();
      post({
        channel: WEB_HOST_CHANNEL,
        type: "settingsUpdated",
        settings: cfg.settings,
        defaultPageSize: cfg.defaultPageSize,
        maxQueryRows: cfg.maxQueryRows,
      });
    });

    webviewPanel.onDidDispose(() => {
      msgSub.dispose();
      cfgSub.dispose();
    });

    // Assign HTML only after message/config listeners are attached so webHostReady is never dropped.
    wv.html = renderViewerDocumentHtml({
      filePath: document.uri.toString(true),
      displayLabel: fileName,
      styleHref: String(styleUri),
      scriptHref: String(scriptUri),
      editorHref: String(editorUri),
      preScripts: [String(runtimeUri)],
      bodyDataAttrs: {
        "wasm-url": String(wasmUri),
        "worker-url": String(workerUri),
      },
      nonce,
      csp: `${csp};`,
      modKey,
    });
  }
}

function resolveWebViewType(uri: vscode.Uri): string | undefined {
  const lower = (uri.path || "").toLowerCase();
  if (
    lower.endsWith(".csv") ||
    lower.endsWith(".tsv") ||
    lower.endsWith(".json") ||
    lower.endsWith(".jsonl") ||
    lower.endsWith(".ndjson")
  ) {
    return TEXT_VIEWER_VIEW_TYPE;
  }
  if (
    WEB_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(`.${ext}`))
  ) {
    return DATA_VIEWER_VIEW_TYPE;
  }
  return undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new DripViewWebEditorProvider(context);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(DATA_VIEWER_VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerCustomEditorProvider(TEXT_VIEWER_VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand(
      "dripview.openFile",
      async (uri?: vscode.Uri) => {
        let target = uri;
        if (!target) {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
            filters: {
              "Web-Supported Data Files": [...WEB_SUPPORTED_EXTENSIONS],
            },
          });
          if (!picked || picked.length === 0) return;
          target = picked[0];
        }
        const viewType = resolveWebViewType(target) ?? DATA_VIEWER_VIEW_TYPE;
        await vscode.commands.executeCommand("vscode.openWith", target, viewType);
      }
    )
  );
}

export function deactivate(): void {}
