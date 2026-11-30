import * as vscode from "vscode";
import * as path from "path";
import { sessionRegistry, type RegisteredSession } from "./sessionRegistry";
import { DripViewSession } from "./viewerSession";
import type { DeepLinkTarget } from "./shared/types";

function initialTabLabel(uri: vscode.Uri): string {
  if (uri.scheme === "file") {
    return path.basename(uri.fsPath);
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

    await DripViewPanel.initWithPanel(panel, context, fileUri, target);
  }

  static async initWithPanel(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri,
    target?: DeepLinkTarget
  ): Promise<DripViewPanel> {
    const viewer = new DripViewPanel(panel, context, fileUri);
    await viewer.session.initialize(target);
    return viewer;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri
  ) {
    this.panel = panel;
    this.fileUri = fileUri;
    this.session = new DripViewSession(
      context,
      panel.webview,
      fileUri,
      (resolvedLabel) => {
        this.panel.title = `DripView: ${resolvedLabel}`;
      }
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
