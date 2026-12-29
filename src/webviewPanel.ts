import * as vscode from "vscode";
import * as path from "path";
import { resolveRawRemoteDatasetUri } from "./connectionResolver";
import { formatVirtualDisplayLabel } from "./gitSupport";
import {
  isRemoteDatasetUri,
  parseRemoteDatasetUri,
} from "./remoteDatasetUri";
import {
  SCRATCHPAD_URI_SCHEME,
  formatScratchpadLabel,
} from "./scratchpadUri";
import { sessionRegistry, type RegisteredSession } from "./sessionRegistry";
import { DripViewSession, type GitDiffSessionConfig } from "./viewerSession";
import type { DeepLinkTarget } from "./shared/types";

function initialTabLabel(uri: vscode.Uri): string {
  if (uri.scheme === "file") {
    return path.basename(uri.fsPath);
  }
  if (uri.scheme === "git") {
    return formatVirtualDisplayLabel(uri);
  }
  if (uri.scheme.toLowerCase() === SCRATCHPAD_URI_SCHEME) {
    return formatScratchpadLabel(uri);
  }
  const raw = resolveRawRemoteDatasetUri(uri);
  if (isRemoteDatasetUri(raw)) {
    try {
      return parseRemoteDatasetUri(raw).displayLabel;
    } catch {
      /* fallback below */
    }
  }
  const clean = uri.path.replace(/^\/+/, "");
  return clean ? `${uri.authority}: ${clean}` : uri.toString();
}

export class DripViewPanel {
  static readonly viewType = "dripviewPanel";

  private readonly panel: vscode.WebviewPanel;
  private readonly session: DripViewSession;
  private readonly fileUri: vscode.Uri;
  private readonly registryEntry: RegisteredSession;
  private readonly disposables: vscode.Disposable[] = [];

  static async createOrShow(
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri,
    target?: DeepLinkTarget
  ): Promise<void> {
    const existing = sessionRegistry.get(fileUri);
    if (existing) {
      existing.panel.reveal();
      if (target) {
        await existing.session.applyTarget(target);
      }
      return;
    }

    const label = initialTabLabel(fileUri);
    const panel = vscode.window.createWebviewPanel(
      DripViewPanel.viewType,
      `DripView: ${label}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, "dist"),
          vscode.Uri.joinPath(context.extensionUri, "src", "webview"),
        ],
      }
    );

    DripViewPanel.initWithPanel(panel, context, fileUri, target);
  }

  static initWithPanel(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri,
    target?: DeepLinkTarget
  ): DripViewPanel {
    const viewer = new DripViewPanel(panel, context, fileUri);
    void viewer.session.initialize(target);
    return viewer;
  }

  static async openGitDiff(
    context: vscode.ExtensionContext,
    config: GitDiffSessionConfig
  ): Promise<void> {
    const diffUri = vscode.Uri.parse(
      `dripview-diff://git/${encodeURIComponent(path.resolve(config.workingFilePath))}?ref=${encodeURIComponent(config.baseRef)}`
    );
    const existing = sessionRegistry.get(diffUri);
    if (existing) {
      try {
        config.cleanupBase();
      } catch {
        /* ignore cleanup */
      }
      existing.panel.reveal();
      return;
    }

    const label = `${path.basename(config.workingFilePath)} (${config.baseDisplayRef} ↔ Working Tree)`;
    const panel = vscode.window.createWebviewPanel(
      DripViewPanel.viewType,
      `Diff: ${label}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, "dist"),
          vscode.Uri.joinPath(context.extensionUri, "src", "webview"),
        ],
      }
    );

    const viewer = new DripViewPanel(panel, context, diffUri, config);
    void viewer.session.initialize();
  }

  private constructor(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri,
    gitDiffConfig?: GitDiffSessionConfig
  ) {
    this.panel = panel;
    this.fileUri = fileUri;
    this.session = new DripViewSession(
      context,
      panel.webview,
      fileUri,
      (resolvedLabel) => {
        this.panel.title = gitDiffConfig
          ? `Diff: ${resolvedLabel}`
          : `DripView: ${resolvedLabel}`;
      },
      gitDiffConfig
    );
    this.registryEntry = { panel: this.panel, session: this.session };
    sessionRegistry.register(fileUri, this.registryEntry);

    this.panel.onDidChangeViewState(
      (e) => {
        if (e.webviewPanel.active) {
          sessionRegistry.markFocused(this.registryEntry);
        }
      },
      null,
      this.disposables
    );

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  dispose(): void {
    sessionRegistry.unregister(this.fileUri, this.registryEntry);
    this.session.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
