import * as path from "path";
import * as vscode from "vscode";
import { getNonce, renderViewerDocumentHtml } from "./viewerMarkup";

export { getNonce, renderViewerDocumentHtml, type ViewerHtmlOptions } from "./viewerMarkup";

export function getViewerHtml(
  wv: vscode.Webview,
  extensionUri: vscode.Uri,
  filePath: string,
  displayLabel?: string
): string {
  const styleUri = wv.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "src", "webview", "style.css")
  );
  const scriptUri = wv.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "webview.js")
  );
  const editorScriptUri = wv.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "editor.js")
  );
  const diagramScriptUri = wv.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "diagram.js")
  );
  const nonce = getNonce();
  const fileName = displayLabel || path.basename(filePath);
  const modKey = process.platform === "darwin" ? "Cmd" : "Ctrl";

  return renderViewerDocumentHtml({
    filePath,
    displayLabel: fileName,
    styleHref: String(styleUri),
    scriptHref: String(scriptUri),
    editorHref: String(editorScriptUri),
    diagramHref: String(diagramScriptUri),
    nonce,
    csp: `default-src 'none'; img-src data:; style-src ${wv.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`,
    modKey,
  });
}
