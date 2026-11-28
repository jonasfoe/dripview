import * as vscode from "vscode";
import * as path from "path";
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
  private static panels = new Map<string, DripViewPanel>();

  private readonly panel: vscode.WebviewPanel;
  private readonly session: DripViewSession;
  private readonly panelKey: string;
  private readonly disposables: vscode.Disposable[] = [];

  static async createOrShow(
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri,
    target?: DeepLinkTarget
  ): Promise<void> {
    const key = fileUri.toString();
    const label = initialTabLabel(fileUri);

    const existing = DripViewPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal();
      if (target) {
        await existing.session.applyTarget(target);
      }
      return;
    }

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
    const key = fileUri.toString();
    DripViewPanel.panels.get(key)?.dispose();
    const viewer = new DripViewPanel(panel, context, fileUri);
    DripViewPanel.panels.set(key, viewer);
    await viewer.session.initialize(target);
    return viewer;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri
  ) {
    this.panel = panel;
    this.panelKey = fileUri.toString();
    this.session = new DripViewSession(
      context,
      panel.webview,
      fileUri,
      (resolvedLabel) => {
        this.panel.title = `DripView: ${resolvedLabel}`;
      }
    );

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  dispose(): void {
    DripViewPanel.panels.delete(this.panelKey);
    this.session.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
