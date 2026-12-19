import type { ViewerSettings } from "../shared/types";

export const WEB_HOST_CHANNEL = "dripview-web-host" as const;

export const WEB_MAX_FILE_BYTES = 512 * 1024 * 1024; // 512 MiB soft ceiling for 32-bit WASM linear memory

export const WEB_SUPPORTED_EXTENSIONS = [
  "parquet",
  "geoparquet",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "ndjson",
  "duckdb",
  "ddb",
  "arrow",
  "arrows",
  "ipc",
  "feather",
] as const;

export interface WebHostInitFileMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "initFile";
  fileName: string;
  filePath: string;
  bytes: Uint8Array;
  settings: ViewerSettings;
  history: string[];
  defaultPageSize: number;
  maxQueryRows: number;
}

export interface WebHostReloadFileMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "reloadFile";
  fileName: string;
  bytes: Uint8Array;
}

export interface WebHostAttachFileDataMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "attachFileData";
  fileName: string;
  bytes: Uint8Array;
}

export interface WebHostExportResultMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "exportResult";
  ok: boolean;
  path?: string;
  cancelled?: boolean;
  error?: string;
}

export interface WebHostSettingsUpdatedMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "settingsUpdated";
  settings: ViewerSettings;
  defaultPageSize?: number;
  maxQueryRows?: number;
}

export interface WebHostErrorMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "hostError";
  message: string;
}

export type WebHostToRuntimeMsg =
  | WebHostInitFileMsg
  | WebHostReloadFileMsg
  | WebHostAttachFileDataMsg
  | WebHostExportResultMsg
  | WebHostSettingsUpdatedMsg
  | WebHostErrorMsg;

export type WebRuntimeToHostMsg =
  | { channel: typeof WEB_HOST_CHANNEL; type: "webHostReady" }
  | { channel: typeof WEB_HOST_CHANNEL; type: "requestReload" }
  | { channel: typeof WEB_HOST_CHANNEL; type: "requestAttachFile" }
  | {
      channel: typeof WEB_HOST_CHANNEL;
      type: "saveExport";
      format: "csv" | "parquet" | "json";
      defaultFileName: string;
      bytes: Uint8Array;
    }
  | {
      channel: typeof WEB_HOST_CHANNEL;
      type: "writeClipboard";
      text: string;
    }
  | {
      channel: typeof WEB_HOST_CHANNEL;
      type: "saveHistory";
      history: string[];
    }
  | {
      channel: typeof WEB_HOST_CHANNEL;
      type: "notify";
      level: "info" | "warn" | "error";
      message: string;
    };

export function isWebHostToRuntimeMsg(
  value: unknown
): value is WebHostToRuntimeMsg {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { channel?: unknown }).channel === WEB_HOST_CHANNEL &&
    typeof (value as { type?: unknown }).type === "string"
  );
}
