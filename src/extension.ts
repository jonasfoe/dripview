import * as vscode from "vscode";
import { DripViewPanel } from "./webviewPanel";
import { DripViewEditorProvider } from "./customEditorProvider";
import { SUPPORTED_DATA_EXTENSIONS, type DeepLinkTarget } from "./shared/types";

export interface DripViewApi {
  openFile(uri?: vscode.Uri | string): Promise<void>;
  openAt(uri: vscode.Uri | string, target?: DeepLinkTarget): Promise<void>;
}

function normalizeUri(uri: vscode.Uri | string): vscode.Uri {
  if (typeof uri !== "string") return uri;
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(uri)) {
    return vscode.Uri.parse(uri);
  }
  return vscode.Uri.file(uri);
}

export function activate(context: vscode.ExtensionContext): DripViewApi {
  console.log("[DripView] Extension activating...");

  const provider = new DripViewEditorProvider(context);
  const editorProvider = vscode.window.registerCustomEditorProvider(
    DripViewEditorProvider.viewType,
    provider,
    { webviewOptions: { retainContextWhenHidden: true } }
  );
  const textEditorProvider = vscode.window.registerCustomEditorProvider(
    DripViewEditorProvider.textViewType,
    provider,
    { webviewOptions: { retainContextWhenHidden: true } }
  );

  const openFile = async (uri?: vscode.Uri | string): Promise<void> => {
    let targetUri: vscode.Uri | undefined = uri ? normalizeUri(uri) : undefined;
    if (!targetUri) {
      const files = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: {
          "Data Files": [...SUPPORTED_DATA_EXTENSIONS],
        },
      });
      if (!files || files.length === 0) return;
      targetUri = files[0];
    }
    await DripViewPanel.createOrShow(context, targetUri);
  };

  const openAt = async (
    uri: vscode.Uri | string,
    target?: DeepLinkTarget
  ): Promise<void> => {
    if (!uri) {
      await openFile();
      return;
    }
    await DripViewPanel.createOrShow(context, normalizeUri(uri), target);
  };

  const openFileCmd = vscode.commands.registerCommand(
    "dripview.openFile",
    openFile
  );
  const openAtCmd = vscode.commands.registerCommand("dripview.openAt", openAt);

  context.subscriptions.push(
    editorProvider,
    textEditorProvider,
    openFileCmd,
    openAtCmd
  );
  console.log(
    "[DripView] Custom editor provider registered for viewType:",
    DripViewEditorProvider.viewType
  );

  return { openFile, openAt };
}

export function deactivate(): void {}
