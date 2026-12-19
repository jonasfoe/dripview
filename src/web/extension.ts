import * as vscode from "vscode";
import {
  DEFAULT_VIEWER_SETTINGS,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  normalizeMaxAutoColWidth,
  normalizePageSize,
  type ExtensionMessage,
  type ViewerSettings,
} from "../shared/types";
import { getNonce, renderViewerDocumentHtml } from "../viewerMarkup";
import {
  DuckDBWasmProvider,
  WEB_MAX_FILE_BYTES,
  WEB_SUPPORTED_EXTENSIONS,
} from "./duckdbWasmProvider";
import {
  getSharedWasmDuckDB,
  resetSharedWasmDuckDB,
} from "./sharedWasmInstance";
import { WebSessionController } from "./webSession";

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
    const scriptUri = wv.asWebviewUri(
      vscode.Uri.joinPath(extUri, "dist", "webview.js")
    );
    const editorUri = wv.asWebviewUri(
      vscode.Uri.joinPath(extUri, "dist", "editor.js")
    );

    const fileName = getUriBaseName(document.uri);
    const nonce = getNonce();
    const modKey =
      typeof navigator !== "undefined" && navigator.userAgent.includes("Mac")
        ? "Cmd"
        : "Ctrl";

    const readBytesWithGuard = async (
      uri: vscode.Uri
    ): Promise<Uint8Array | null> => {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > WEB_MAX_FILE_BYTES) {
        const mb = Math.round(stat.size / (1024 * 1024));
        const limitMb = Math.round(WEB_MAX_FILE_BYTES / (1024 * 1024));
        session.handleHostError(
          `This file is ${mb} MiB, which exceeds DripView Web's ${limitMb} MiB in-browser memory limit. Open it in DripView Desktop for streaming access.`
        );
        return null;
      }
      return vscode.workspace.fs.readFile(uri);
    };

    const session = new WebSessionController({
      postToUi: (msg) => {
        void wv.postMessage(msg);
      },
      hostActions: {
        requestReload: () => {
          void (async () => {
            try {
              const bytes = await readBytesWithGuard(document.uri);
              if (!bytes) return;
              await session.reloadFile(fileName, bytes);
            } catch (err) {
              session.handleHostError(
                err instanceof Error ? err.message : String(err)
              );
            }
          })();
        },
        requestAttachFile: () => {
          void (async () => {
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
              await session.attachFileData(getUriBaseName(target), bytes);
            } catch (err) {
              session.handleHostError(
                err instanceof Error ? err.message : String(err)
              );
            }
          })();
        },
        saveExport: (format, defaultFileName, bytes) => {
          void (async () => {
            const filterLabel =
              format === "csv"
                ? "CSV Files"
                : format === "parquet"
                  ? "Parquet Files"
                  : "JSON Files";
            const parentDir = vscode.Uri.joinPath(document.uri, "..");
            const saveUri = await vscode.window.showSaveDialog({
              defaultUri: vscode.Uri.joinPath(parentDir, defaultFileName),
              filters: { [filterLabel]: [format] },
            });
            if (!saveUri) {
              session.handleExportResult({ ok: false, cancelled: true });
              return;
            }
            try {
              await vscode.workspace.fs.writeFile(saveUri, bytes);
              session.handleExportResult({
                ok: true,
                path: saveUri.toString(true),
              });
            } catch (err) {
              session.handleExportResult({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })();
        },
        writeClipboard: (text) => {
          void vscode.env.clipboard.writeText(text);
        },
        saveHistory: (history) => {
          void this.context.globalState.update(HISTORY_KEY, history);
        },
        notify: (level, message) => {
          if (level === "error") {
            void vscode.window.showErrorMessage(message);
          } else if (level === "warn") {
            void vscode.window.showWarningMessage(message);
          } else {
            void vscode.window.showInformationMessage(message);
          }
        },
      },
      createProvider: (init) =>
        new DuckDBWasmProvider({
          fileName: init.fileName,
          filePath: init.filePath,
          bytes: init.bytes,
          getSharedDb: () => getSharedWasmDuckDB(this.context.extensionUri),
        }),
    });

    const msgSub = wv.onDidReceiveMessage((msg: ExtensionMessage) => {
      void session.handleUiMessage(msg);
    });

    const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("dripview")) return;
      const cfg = readViewerSettings();
      session.handleSettingsUpdated(
        cfg.settings,
        cfg.defaultPageSize,
        cfg.maxQueryRows
      );
    });

    webviewPanel.onDidDispose(() => {
      msgSub.dispose();
      cfgSub.dispose();
      session.dispose();
    });

    // Assign HTML only after message/config listeners are attached so "ready" is never dropped.
    wv.html = renderViewerDocumentHtml({
      filePath: document.uri.toString(true),
      displayLabel: fileName,
      styleHref: String(styleUri),
      scriptHref: String(scriptUri),
      editorHref: String(editorUri),
      nonce,
      csp: `default-src 'none'; style-src ${wv.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`,
      modKey,
      initialLoading: true,
      initialLoadingTitle: "Compiling DuckDB-Wasm…",
      initialLoadingSubtitle:
        "One-time WebAssembly setup in your browser — subsequent files open instantly.",
    });

    // Prefetch file bytes & initialize shared DuckDB-Wasm concurrently with webview boot.
    try {
      const bytes = await readBytesWithGuard(document.uri);
      if (!bytes) return;
      const cfg = readViewerSettings();
      const history = this.context.globalState.get<string[]>(HISTORY_KEY, []);
      await session.initFile({
        fileName,
        filePath: document.uri.toString(true),
        bytes,
        settings: cfg.settings,
        history,
        defaultPageSize: cfg.defaultPageSize,
        maxQueryRows: cfg.maxQueryRows,
      });
    } catch (err) {
      session.handleHostError(err instanceof Error ? err.message : String(err));
    }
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
  if (WEB_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(`.${ext}`))) {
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

export function deactivate(): void {
  resetSharedWasmDuckDB();
}
