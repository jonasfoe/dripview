import * as vscode from "vscode";
import {
  PUBLIC_REMOTE_DATASETS,
  isRemoteDatasetUri,
  parseRemoteDatasetUri,
  resolveBrowserRemoteUrl,
} from "../remoteDatasetUri";
import { formatScratchpadLabel } from "../scratchpadUri";
import {
  DEFAULT_VIEWER_SETTINGS,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  imageMimeLabel,
  imageMimeToExt,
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
const WEB_PANEL_VIEW_TYPE = "dripviewWebPanel";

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
      columnSparklines: cfg.get<boolean>(
        "columnSparklines",
        DEFAULT_VIEWER_SETTINGS.columnSparklines
      ),
      showAskAiButton: cfg.get<boolean>(
        "showAskAiButton",
        DEFAULT_VIEWER_SETTINGS.showAskAiButton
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

async function promptWebRemoteUrl(
  title: string
): Promise<{
  rawUri: string;
  fileName: string;
  resolvedUrl: string;
  displayLabel: string;
} | null> {
  const presets = PUBLIC_REMOTE_DATASETS.filter((p) => p.browserCors);
  type WebRemotePick = vscode.QuickPickItem & { uri?: string; custom?: boolean };
  const items: WebRemotePick[] = [
    {
      label: "$(link) Enter custom URL / URI…",
      description: "hf://, s3://, gs://, or https://",
      detail: "Open a CORS-enabled remote dataset via DuckDB-Wasm HTTP",
      custom: true,
    },
    ...presets.map((preset) => ({
      label: `$(globe) ${preset.label}`,
      description: preset.format,
      detail: `${preset.uri} — ${preset.description}`,
      uri: preset.uri,
    })),
  ];

  const picked = await vscode.window.showQuickPick(items, {
    title,
    placeHolder: "Paste a CORS-enabled URI or pick a public dataset",
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!picked) return null;

  let rawUri = "";
  if (picked.custom) {
    const entered = await vscode.window.showInputBox({
      title,
      prompt: "Enter a CORS-enabled hf://, s3://, gs://, or https:// URI",
      placeHolder:
        "hf://datasets/nyu-mll/glue/sst2/validation-00000-of-00001.parquet",
      ignoreFocusOut: true,
      validateInput: (val) => {
        const trimmed = val.trim();
        if (!trimmed) return "Enter a remote URI";
        if (!isRemoteDatasetUri(trimmed)) {
          return "URI must start with hf://, s3://, gs://, or https://";
        }
        try {
          const parsed = parseRemoteDatasetUri(trimmed);
          const resolved = resolveBrowserRemoteUrl(parsed);
          return resolved.ok ? null : resolved.reason;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    });
    if (!entered) return null;
    rawUri = entered.trim();
  } else if (picked.uri) {
    rawUri = picked.uri;
  } else {
    return null;
  }

  const parsed = parseRemoteDatasetUri(rawUri);
  const resolved = resolveBrowserRemoteUrl(parsed);
  if (!resolved.ok) {
    void vscode.window.showErrorMessage(resolved.reason);
    return null;
  }
  return {
    rawUri: parsed.normalizedUri,
    fileName: resolved.fileName,
    resolvedUrl: resolved.url,
    displayLabel: parsed.displayLabel,
  };
}

interface WebPanelSource {
  fileName: string;
  filePath: string;
  displayLabel: string;
  documentUri?: vscode.Uri;
  remoteUrl?: string;
  scratchpad?: boolean;
}

async function setupWebSessionPanel(
  context: vscode.ExtensionContext,
  webviewPanel: vscode.WebviewPanel,
  source: WebPanelSource
): Promise<void> {
  const wv = webviewPanel.webview;
  const extUri = context.extensionUri;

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
  const diagramUri = wv.asWebviewUri(
    vscode.Uri.joinPath(extUri, "dist", "diagram.js")
  );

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
            if (source.documentUri) {
              const bytes = await readBytesWithGuard(source.documentUri);
              if (!bytes) return;
              await session.reloadFile(source.fileName, bytes);
            } else if (source.remoteUrl) {
              const cfg = readViewerSettings();
              const history = context.globalState.get<string[]>(HISTORY_KEY, []);
              await session.initFile({
                fileName: source.fileName,
                filePath: source.filePath,
                remoteUrl: source.remoteUrl,
                settings: cfg.settings,
                history,
                defaultPageSize: cfg.defaultPageSize,
                maxQueryRows: cfg.maxQueryRows,
              });
            }
          } catch (err) {
            session.handleHostError(
              err instanceof Error ? err.message : String(err)
            );
          }
        })();
      },
      requestAttachFile: () => {
        void (async () => {
          const choice = await vscode.window.showQuickPick(
            [
              {
                label: "$(file-add) Attach Local File…",
                description: "Parquet, DuckDB, Arrow/Feather, CSV, TSV, JSON",
                action: "local" as const,
              },
              {
                label: "$(globe) Attach Remote Dataset / URL…",
                description: "CORS-enabled hf://, s3://, gs://, or https://",
                action: "remote" as const,
              },
            ],
            {
              title: "Attach Data Source",
              placeHolder: "Choose a local file or remote URL to attach",
            }
          );
          if (!choice) return;
          try {
            if (choice.action === "local") {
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
              const target = picked[0];
              const bytes = await readBytesWithGuard(target);
              if (!bytes) return;
              await session.attachFileData(getUriBaseName(target), bytes);
            } else {
              const remote = await promptWebRemoteUrl(
                "Attach Remote Dataset / URL"
              );
              if (!remote) return;
              await session.attachRemoteUrl(
                remote.fileName,
                remote.resolvedUrl,
                remote.displayLabel
              );
            }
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
          const baseDir = source.documentUri
            ? vscode.Uri.joinPath(source.documentUri, "..")
            : vscode.workspace.workspaceFolders?.[0]?.uri;
          const saveUri = await vscode.window.showSaveDialog({
            defaultUri: baseDir
              ? vscode.Uri.joinPath(baseDir, defaultFileName)
              : undefined,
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
      saveImage: (defaultFileName, mime, bytes) => {
        void (async () => {
          const ext = imageMimeToExt(mime);
          const baseDir = source.documentUri
            ? vscode.Uri.joinPath(source.documentUri, "..")
            : vscode.workspace.workspaceFolders?.[0]?.uri;
          const saveUri = await vscode.window.showSaveDialog({
            defaultUri: baseDir
              ? vscode.Uri.joinPath(baseDir, defaultFileName)
              : undefined,
            filters: { [`${imageMimeLabel(mime)} Image`]: [ext] },
          });
          if (!saveUri) return;
          try {
            await vscode.workspace.fs.writeFile(saveUri, bytes);
            void vscode.window.showInformationMessage(
              `Saved ${saveUri.path.split("/").pop() || defaultFileName}`
            );
          } catch (err) {
            void vscode.window.showErrorMessage(
              `Failed to save image: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        })();
      },
      writeClipboard: (text) => {
        void vscode.env.clipboard.writeText(text);
      },
      saveHistory: (history) => {
        void context.globalState.update(HISTORY_KEY, history);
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
      pickCompareTable: async (sourceTable, candidates) =>
        vscode.window.showQuickPick(candidates, {
          title: `Compare "${sourceTable}" with…`,
          placeHolder: "Select a table to compare against",
        }),
    },
    createProvider: (init) =>
      new DuckDBWasmProvider({
        fileName: init.fileName,
        filePath: init.filePath,
        bytes: init.bytes,
        remoteUrl: init.remoteUrl,
        scratchpad: init.scratchpad,
        getSharedDb: () => getSharedWasmDuckDB(extUri),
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
    filePath: source.filePath,
    displayLabel: source.displayLabel,
    styleHref: String(styleUri),
    scriptHref: String(scriptUri),
    editorHref: String(editorUri),
    diagramHref: String(diagramUri),
    nonce,
    csp: `default-src 'none'; img-src data:; style-src ${wv.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`,
    modKey,
    initialLoading: !source.scratchpad,
  });

  try {
    const cfg = readViewerSettings();
    const history = context.globalState.get<string[]>(HISTORY_KEY, []);
    if (source.documentUri) {
      const bytes = await readBytesWithGuard(source.documentUri);
      if (!bytes) return;
      await session.initFile({
        fileName: source.fileName,
        filePath: source.filePath,
        bytes,
        settings: cfg.settings,
        history,
        defaultPageSize: cfg.defaultPageSize,
        maxQueryRows: cfg.maxQueryRows,
      });
    } else if (source.remoteUrl) {
      await session.initFile({
        fileName: source.fileName,
        filePath: source.filePath,
        remoteUrl: source.remoteUrl,
        settings: cfg.settings,
        history,
        defaultPageSize: cfg.defaultPageSize,
        maxQueryRows: cfg.maxQueryRows,
      });
    } else if (source.scratchpad) {
      await session.initFile({
        fileName: source.fileName,
        filePath: source.filePath,
        scratchpad: true,
        settings: cfg.settings,
        history,
        defaultPageSize: cfg.defaultPageSize,
        maxQueryRows: cfg.maxQueryRows,
      });
    }
  } catch (err) {
    session.handleHostError(err instanceof Error ? err.message : String(err));
  }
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
    const fileName = getUriBaseName(document.uri);
    await setupWebSessionPanel(this.context, webviewPanel, {
      fileName,
      filePath: document.uri.toString(true),
      displayLabel: fileName,
      documentUri: document.uri,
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
  if (WEB_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(`.${ext}`))) {
    return DATA_VIEWER_VIEW_TYPE;
  }
  return undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new DripViewWebEditorProvider(context);
  let scratchpadCounter = 0;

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
    ),
    vscode.commands.registerCommand(
      "dripview.openRemoteUrl",
      async (rawArg?: string) => {
        let remote: {
          rawUri: string;
          fileName: string;
          resolvedUrl: string;
          displayLabel: string;
        } | null = null;
        if (typeof rawArg === "string" && rawArg.trim()) {
          try {
            const parsed = parseRemoteDatasetUri(rawArg.trim());
            const resolved = resolveBrowserRemoteUrl(parsed);
            if (!resolved.ok) {
              void vscode.window.showErrorMessage(resolved.reason);
              return;
            }
            remote = {
              rawUri: parsed.normalizedUri,
              fileName: resolved.fileName,
              resolvedUrl: resolved.url,
              displayLabel: parsed.displayLabel,
            };
          } catch (err) {
            void vscode.window.showErrorMessage(
              err instanceof Error ? err.message : String(err)
            );
            return;
          }
        } else {
          remote = await promptWebRemoteUrl(
            "DripView: Open Remote Dataset / URL"
          );
        }
        if (!remote) return;

        const panel = vscode.window.createWebviewPanel(
          WEB_PANEL_VIEW_TYPE,
          `DripView: ${remote.displayLabel}`,
          vscode.ViewColumn.One,
          { enableScripts: true, retainContextWhenHidden: true }
        );
        await setupWebSessionPanel(context, panel, {
          fileName: remote.fileName,
          filePath: remote.rawUri,
          displayLabel: remote.displayLabel,
          remoteUrl: remote.resolvedUrl,
        });
      }
    ),
    vscode.commands.registerCommand("dripview.newScratchpad", async () => {
      scratchpadCounter += 1;
      const label = formatScratchpadLabel(`session/${scratchpadCounter}`);
      const panel = vscode.window.createWebviewPanel(
        WEB_PANEL_VIEW_TYPE,
        `DripView: ${label}`,
        vscode.ViewColumn.One,
        { enableScripts: true, retainContextWhenHidden: true }
      );
      await setupWebSessionPanel(context, panel, {
        fileName: label,
        filePath: `dripview-scratchpad://session/${scratchpadCounter}`,
        displayLabel: label,
        scratchpad: true,
      });
    })
  );
}

export function deactivate(): void {
  resetSharedWasmDuckDB();
}
