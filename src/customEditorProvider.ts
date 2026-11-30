import * as vscode from "vscode";
import { sessionRegistry } from "./sessionRegistry";
import { DripViewSession } from "./viewerSession";

class DripViewDocument implements vscode.CustomDocument {
  constructor(public readonly uri: vscode.Uri) {}
  dispose(): void {}
}

export class DripViewEditorProvider
  implements vscode.CustomReadonlyEditorProvider<DripViewDocument>
{
  static readonly viewType = "dripview.dataViewer";
  static readonly textViewType = "dripview.textDataViewer";

  constructor(private readonly context: vscode.ExtensionContext) {}

  openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken
  ): DripViewDocument {
    console.log("[DripView] openCustomDocument:", uri.fsPath);
    return new DripViewDocument(uri);
  }

  async resolveCustomEditor(
    document: DripViewDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    console.log("[DripView] resolveCustomEditor:", document.uri.fsPath);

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
      document.uri
    );
    const registryEntry = { panel: webviewPanel, session };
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

    await session.initialize();
  }
}
