import * as vscode from "vscode";
import * as path from "path";
import { DripViewSession } from "./viewerSession";
import type { DeepLinkTarget } from "./shared/types";

export class DripViewPanel {
  static readonly viewType = "dripviewPanel";
  private static panels = new Map<string, DripViewPanel>();

  private readonly panel: vscode.WebviewPanel;
  private readonly session: DripViewSession;
  private readonly filePath: string;
  private readonly disposables: vscode.Disposable[] = [];

  static async createOrShow(
    context: vscode.ExtensionContext,
    fileUri: vscode.Uri,
    target?: DeepLinkTarget
  ): Promise<void> {
    const filePath = fileUri.fsPath;
    const fileName = path.basename(filePath);

    const existing = DripViewPanel.panels.get(filePath);
    if (existing) {
      existing.panel.reveal();
      if (target) {
        await existing.session.applyTarget(target);
      }
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      DripViewPanel.viewType,
      `DripView: ${fileName}`,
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
    const filePath = fileUri.fsPath;
    DripViewPanel.panels.get(filePath)?.dispose();
    const viewer = new DripViewPanel(panel, context, filePath);
    DripViewPanel.panels.set(filePath, viewer);
    await viewer.session.initialize(target);
    return viewer;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    filePath: string
  ) {
    this.panel = panel;
    this.filePath = filePath;
    this.session = new DripViewSession(context, panel.webview, filePath);

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  dispose(): void {
    DripViewPanel.panels.delete(this.filePath);
    this.session.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
