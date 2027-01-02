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
import {
  sessionRegistry,
  type CompanionModeState,
  type RegisteredSession,
} from "./sessionRegistry";
import {
  SQL_COMPANION_URI_SCHEME,
  formatCompanionTabLabel,
  parseCompanionUri,
} from "./sqlRunner/companionUri";
import {
  DripViewSession,
  type DripViewSessionOptions,
  type GitDiffSessionConfig,
} from "./viewerSession";
import type { DeepLinkTarget } from "./shared/types";

export interface CreateOrShowOptions {
  viewColumn?: vscode.ViewColumn;
  preserveFocus?: boolean;
  engineOverride?: "duckdb" | "native";
  fileSearchPaths?: readonly string[];
  companion?: CompanionModeState;
}

function initialTabLabel(uri: vscode.Uri): string {
  if (uri.scheme === "file") {
    return path.basename(uri.fsPath);
  }
  if (uri.scheme.toLowerCase() === SQL_COMPANION_URI_SCHEME) {
    const parsed = parseCompanionUri(uri);
    if (parsed) return formatCompanionTabLabel(parsed);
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

function initialTabTitle(uri: vscode.Uri): string {
  const label = initialTabLabel(uri);
  if (uri.scheme.toLowerCase() === SQL_COMPANION_URI_SCHEME) {
    return `SQL: ${label}`;
  }
  return `DripView: ${label}`;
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
    target?: DeepLinkTarget,
    opts?: CreateOrShowOptions
  ): Promise<RegisteredSession> {
    const existing = sessionRegistry.get(fileUri);
    if (existing) {
      existing.panel.reveal(opts?.viewColumn, opts?.preserveFocus ?? false);
      if (opts?.companion !== undefined && existing.session.setCompanionState) {
        await existing.session.setCompanionState(opts.companion);
      }
      if (target) {
        await existing.session.applyTarget(target);
      }
      return existing;
    }

    const title = initialTabTitle(fileUri);
    const viewColumn = opts?.viewColumn ?? vscode.ViewColumn.One;
    const showOptions = opts?.preserveFocus
      ? { viewColumn, preserveFocus: true }
      : viewColumn;
    const panel = vscode.window.createWebviewPanel(
      DripViewPanel.viewType,
      title,
      showOptions,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, "dist"),
          vscode.Uri.joinPath(context.extensionUri, "src", "webview"),
        ],
      }
    );

    const sessionOpts: DripViewSessionOptions | undefined =
      opts?.engineOverride || opts?.fileSearchPaths || opts?.companion
        ? {
            engineOverride: opts.engineOverride,
            fileSearchPaths: opts.fileSearchPaths,
            companion: opts.companion,
          }
        : undefined;

    const viewer = DripViewPanel.initWithPanel(
      panel,
      context,
      fileUri,
      target,
      sessionOpts
    );
    return viewer.registryEntry;
  }

  static initWithPanel(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri,
    target?: DeepLinkTarget,
    sessionOpts?: DripViewSessionOptions
  ): DripViewPanel {
    const viewer = new DripViewPanel(
      panel,
      context,
      fileUri,
      undefined,
      sessionOpts
    );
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
    gitDiffConfig?: GitDiffSessionConfig,
    sessionOpts?: DripViewSessionOptions
  ) {
    this.panel = panel;
    this.fileUri = fileUri;
    const isCompanion = fileUri.scheme.toLowerCase() === SQL_COMPANION_URI_SCHEME;
    this.session = new DripViewSession(
      context,
      panel.webview,
      fileUri,
      (resolvedLabel) => {
        this.panel.title = gitDiffConfig
          ? `Diff: ${resolvedLabel}`
          : isCompanion
            ? `SQL: ${resolvedLabel}`
            : `DripView: ${resolvedLabel}`;
      },
      gitDiffConfig,
      sessionOpts
    );
    this.registryEntry = {
      panel: this.panel,
      session: this.session,
      uri: fileUri,
      kind: "panel",
    };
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
