import * as vscode from "vscode";
import { isDirectoryPath } from "./folderDataset";
import { sessionRegistry, uriSessionKey } from "./sessionRegistry";
import type { DeepLinkTarget } from "./shared/types";
import { DripViewSession } from "./viewerSession";

const DATA_VIEWER_SUFFIXES = [
  ".csv.gz",
  ".tsv.gz",
  ".jsonl.gz",
  ".ndjson.gz",
  ".json.gz",
  ".csv.zst",
  ".tsv.zst",
  ".jsonl.zst",
  ".ndjson.zst",
  ".json.zst",
  ".parquet",
  ".geoparquet",
  ".vortex",
  ".duckdb",
  ".ddb",
  ".sqlite",
  ".sqlite3",
  ".xlsx",
  ".arrow",
  ".arrows",
  ".ipc",
  ".feather",
  ".mzpeak",
  ".tacozip",
] as const;

const TEXT_VIEWER_SUFFIXES = [
  ".csv",
  ".tsv",
  ".jsonl",
  ".ndjson",
  ".json",
] as const;

const PENDING_TARGET_TTL_MS = 15_000;

export function resolveCustomEditorViewType(uri: {
  scheme: string;
  fsPath: string;
  path?: string;
}): string | undefined {
  if (uri.scheme !== "file") return undefined;
  const target = (uri.fsPath || uri.path || "").toLowerCase();
  if (!target) return undefined;
  if (uri.fsPath && isDirectoryPath(uri.fsPath)) return undefined;
  if (DATA_VIEWER_SUFFIXES.some((ext) => target.endsWith(ext))) {
    return DripViewEditorProvider.viewType;
  }
  if (TEXT_VIEWER_SUFFIXES.some((ext) => target.endsWith(ext))) {
    return DripViewEditorProvider.textViewType;
  }
  return undefined;
}

class DripViewDocument implements vscode.CustomDocument {
  constructor(public readonly uri: vscode.Uri) {}
  dispose(): void {}
}

export class DripViewEditorProvider
  implements vscode.CustomReadonlyEditorProvider<DripViewDocument>
{
  static readonly viewType = "dripview.dataViewer";
  static readonly textViewType = "dripview.textDataViewer";

  private readonly pendingTargets = new Map<
    string,
    { target?: DeepLinkTarget; expiresAt: number }
  >();

  constructor(private readonly context: vscode.ExtensionContext) {}

  setPendingTarget(uri: vscode.Uri, target?: DeepLinkTarget): void {
    const now = Date.now();
    for (const [k, v] of this.pendingTargets) {
      if (v.expiresAt <= now) {
        this.pendingTargets.delete(k);
      }
    }
    this.pendingTargets.set(uriSessionKey(uri), {
      target,
      expiresAt: now + PENDING_TARGET_TTL_MS,
    });
  }

  clearPendingTarget(uri: vscode.Uri): void {
    this.pendingTargets.delete(uriSessionKey(uri));
  }

  consumePendingTarget(uri: vscode.Uri): DeepLinkTarget | undefined {
    const key = uriSessionKey(uri);
    const entry = this.pendingTargets.get(key);
    if (!entry) return undefined;
    this.pendingTargets.delete(key);
    if (Date.now() > entry.expiresAt) return undefined;
    return entry.target;
  }

  openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken
  ): DripViewDocument {
    console.log(
      "[DripView] openCustomDocument:",
      uri.scheme === "file" ? uri.fsPath : uri.toString()
    );
    return new DripViewDocument(uri);
  }

  async resolveCustomEditor(
    document: DripViewDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    console.log(
      "[DripView] resolveCustomEditor:",
      document.uri.scheme === "file"
        ? document.uri.fsPath
        : document.uri.toString()
    );

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, "dist"),
        vscode.Uri.joinPath(this.context.extensionUri, "src", "webview"),
      ],
    };

    const session = new DripViewSession(
      this.context,
      webviewPanel.webview,
      document.uri,
      undefined,
      undefined,
      { isCustomEditor: true }
    );
    const registryEntry = {
      panel: webviewPanel,
      session,
      uri: document.uri,
      kind: "customEditor" as const,
    };
    sessionRegistry.register(document.uri, registryEntry);

    const viewStateSub = webviewPanel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) {
        sessionRegistry.markFocused(registryEntry);
      }
    });

    webviewPanel.onDidDispose(() => {
      viewStateSub.dispose();
      sessionRegistry.unregister(document.uri, registryEntry);
      session.dispose();
    });

    const pendingTarget = this.consumePendingTarget(document.uri);
    void session.initialize(pendingTarget);
  }
}
