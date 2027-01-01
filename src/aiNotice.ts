import * as vscode from "vscode";

export const AI_PRIVACY_NOTICE_KEY = "dripview.aiPrivacyNoticeAcknowledged";

let inFlightNotice: Promise<boolean> | null = null;

/**
 * Prompts the user once before the first AI invocation in DripView, explaining
 * that schemas, query results, and attached DB metadata are shared with their
 * selected VS Code chat model. Coalesces concurrent calls so parallel tool
 * calls only trigger a single modal prompt.
 */
export async function ensureAiNoticeAcknowledged(
  context: vscode.ExtensionContext
): Promise<boolean> {
  if (context.globalState.get<boolean>(AI_PRIVACY_NOTICE_KEY, false)) {
    return true;
  }

  if (inFlightNotice) {
    return inFlightNotice;
  }

  inFlightNotice = (async () => {
    const choice = await vscode.window.showInformationMessage(
      "DripView AI shares table schemas, query results, and attached database metadata from your active DripView tab with your selected VS Code chat model, and lets the model run read-only SQL queries using your local DuckDB environment and configured database account permissions. Continue?",
      { modal: true },
      "Continue"
    );
    if (choice === "Continue") {
      await context.globalState.update(AI_PRIVACY_NOTICE_KEY, true);
      return true;
    }
    return false;
  })().finally(() => {
    inFlightNotice = null;
  });

  return inFlightNotice;
}
