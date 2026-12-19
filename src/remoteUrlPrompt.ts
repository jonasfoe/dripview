import * as vscode from "vscode";
import {
  PUBLIC_REMOTE_DATASETS,
  isRemoteDatasetUri,
  parseRemoteDatasetUri,
  resolveBrowserRemoteUrl,
  type ParsedRemoteDatasetUri,
} from "./remoteDatasetUri";

export interface PromptRemoteUrlOptions {
  title?: string;
  placeHolder?: string;
  includeMotherDuck?: boolean;
  browserCorsOnly?: boolean;
}

export async function promptRemoteDatasetUri(
  opts: PromptRemoteUrlOptions = {}
): Promise<
  { parsed: ParsedRemoteDatasetUri; motherDuckToken?: string } | undefined
> {
  const title = opts.title ?? "DripView: Open Remote Dataset / URL";
  const placeHolder =
    opts.placeHolder ?? "Paste a custom URI or pick a public dataset";
  const browserCorsOnly = Boolean(opts.browserCorsOnly);
  const includeMotherDuck =
    opts.includeMotherDuck !== false && !browserCorsOnly;

  const presets = browserCorsOnly
    ? PUBLIC_REMOTE_DATASETS.filter((p) => p.browserCors)
    : PUBLIC_REMOTE_DATASETS;

  type RemotePick = vscode.QuickPickItem & { uri?: string; custom?: boolean };
  const items: RemotePick[] = [
    {
      label: "$(link) Enter custom URL / URI…",
      description: includeMotherDuck
        ? "hf://, s3://, gs://, https://, or md:"
        : "hf://, s3://, gs://, or https://",
      detail: includeMotherDuck
        ? "Open any remote dataset directly via DuckDB httpfs or MotherDuck"
        : "Open a CORS-enabled remote dataset directly via DuckDB-Wasm HTTP",
      custom: true,
    },
    ...presets.map((preset) => ({
      label: `$(globe) ${preset.label}`,
      description: preset.format,
      detail: `${preset.uri} — ${preset.description}`,
      uri: preset.uri,
    })),
  ];

  const picked = await vscode.window.showQuickPick(items, {
    title,
    placeHolder,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!picked) return undefined;

  let rawUri = "";
  if (picked.custom) {
    const entered = await vscode.window.showInputBox({
      title,
      prompt: includeMotherDuck
        ? "Enter an hf://, s3://, gs://, https://, or MotherDuck (md:) URI"
        : "Enter a CORS-enabled hf://, s3://, gs://, or https:// URI",
      placeHolder:
        "hf://datasets/nyu-mll/glue/sst2/validation-00000-of-00001.parquet",
      ignoreFocusOut: true,
      validateInput: (val) => {
        const trimmed = val.trim();
        if (!trimmed) return "Enter a remote URI";
        if (!isRemoteDatasetUri(trimmed)) {
          return includeMotherDuck
            ? "URI must start with hf://, s3://, gs://, r2://, https://, http://, or md:"
            : "URI must start with hf://, s3://, gs://, or https://";
        }
        try {
          const parsed = parseRemoteDatasetUri(trimmed);
          if (browserCorsOnly) {
            const resolved = resolveBrowserRemoteUrl(parsed);
            if (!resolved.ok) return resolved.reason;
          }
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    });
    if (!entered) return undefined;
    rawUri = entered.trim();
  } else if (picked.uri) {
    rawUri = picked.uri;
  } else {
    return undefined;
  }

  let parsed: ParsedRemoteDatasetUri;
  try {
    parsed = parseRemoteDatasetUri(rawUri);
    if (browserCorsOnly) {
      const resolved = resolveBrowserRemoteUrl(parsed);
      if (!resolved.ok) {
        void vscode.window.showErrorMessage(resolved.reason);
        return undefined;
      }
    }
  } catch (err) {
    void vscode.window.showErrorMessage(
      err instanceof Error ? err.message : String(err)
    );
    return undefined;
  }

  let motherDuckToken: string | undefined;
  if (parsed.isMotherDuck && includeMotherDuck && !process.env.MOTHERDUCK_TOKEN) {
    const token = await vscode.window.showInputBox({
      title: "MotherDuck Token",
      prompt: `Enter your MotherDuck access token for ${parsed.displayLabel} (kept in memory only)`,
      password: true,
      ignoreFocusOut: true,
    });
    if (token === undefined) return undefined;
    if (token.trim()) {
      motherDuckToken = token.trim();
    }
  }

  return { parsed, motherDuckToken };
}
