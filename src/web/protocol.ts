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

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export interface WebHostInitFileMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "initFile";
  fileName: string;
  filePath: string;
  bytesBase64: string;
  settings: ViewerSettings;
  history: string[];
  defaultPageSize: number;
  maxQueryRows: number;
}

export interface WebHostReloadFileMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "reloadFile";
  fileName: string;
  bytesBase64: string;
}

export interface WebHostAttachFileDataMsg {
  channel: typeof WEB_HOST_CHANNEL;
  type: "attachFileData";
  fileName: string;
  bytesBase64: string;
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
      bytesBase64: string;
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
