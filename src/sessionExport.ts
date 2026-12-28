import * as vscode from "vscode";
import type { IDataProvider } from "./dataProvider";
import { stripDataExtension } from "./duckdbFormatSpecs";
import { normalizeSqlForCopy } from "./shared/types";

export {
  clampCopyRange,
  csvEscCell,
  formatColumnLines,
  formatPageAsCsv,
  formatPageAsJson,
  formatRangeAsCsv,
  formatRangeAsJson,
} from "./shared/exportFormat";

export function truncateAiPreviewRows(
  rows: unknown[][],
  maxChars = 200
): unknown[][] {
  return rows.map((row) =>
    row.map((cell) =>
      typeof cell === "string" && cell.length > maxChars
        ? cell.slice(0, maxChars) + "…"
        : cell
    )
  );
}

export async function exportSqlToFile(opts: {
  provider: IDataProvider;
  sourceUri: vscode.Uri;
  rawSql: string;
  format: "csv" | "parquet" | "json";
}): Promise<{ cancelled: true } | { cancelled: false; path: string }> {
  if (opts.provider.engineKind === "native") {
    throw new Error("Exporting query results requires DuckDB engine mode.");
  }
  const cleanSql = normalizeSqlForCopy(opts.rawSql);
  if (!cleanSql) {
    throw new Error("No exportable query is currently active.");
  }
  const filterMap: Record<"csv" | "parquet" | "json", Record<string, string[]>> =
    {
      csv: { "CSV Files": ["csv"] },
      parquet: { "Parquet Files": ["parquet"] },
      json: { "JSON Files": ["json"] },
    };
  const baseName =
    opts.sourceUri.scheme === "file"
      ? stripDataExtension(opts.sourceUri.fsPath)
      : stripDataExtension(opts.provider.sourceLabel);
  const saveUri = await vscode.window.showSaveDialog({
    filters: filterMap[opts.format],
    defaultUri: vscode.Uri.file(`${baseName}_export.${opts.format}`),
  });
  if (!saveUri) {
    return { cancelled: true };
  }
  const escaped = saveUri.fsPath.replace(/'/g, "''");
  await opts.provider.runQuery(
    `COPY (\n${cleanSql}\n) TO '${escaped}' (FORMAT '${opts.format}')`
  );
  return { cancelled: false, path: saveUri.fsPath };
}
