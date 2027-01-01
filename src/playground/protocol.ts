import type {
  ExtensionMessage,
  WebviewIncomingMessage,
} from "../shared/types";

export interface PlaygroundSample {
  id: "sales" | "warehouse" | "traces";
  label: string;
  fileName: string;
  format: string;
  description: string;
}

export const PLAYGROUND_SAMPLES: readonly PlaygroundSample[] = [
  {
    id: "sales",
    label: "Sales Analytics (Parquet)",
    fileName: "sales_analytics.parquet",
    format: "Parquet",
    description: "1,200 SaaS orders with dates, regions, revenue, tags, and NPS nulls",
  },
  {
    id: "warehouse",
    label: "Warehouse DB (DuckDB)",
    fileName: "warehouse.duckdb",
    format: "DuckDB",
    description: "Multi-table DuckDB database with customers, products, and orders for JOINs",
  },
  {
    id: "traces",
    label: "API Traces (CSV)",
    fileName: "api_traces.csv",
    format: "CSV",
    description: "250 service trace rows with latency, status codes, regions, and tiers",
  },
] as const;

export const PLAYGROUND_ACCEPTED_EXTENSIONS =
  ".parquet,.geoparquet,.duckdb,.ddb,.arrow,.arrows,.ipc,.feather,.csv,.tsv,.json,.jsonl,.ndjson";

export type EmbedMode = "table" | "browser" | "full";
export type EmbedTheme = "dark" | "light";

export function parseEmbedMode(raw: string | null | undefined): EmbedMode | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "table" || normalized === "browser" || normalized === "full") {
    return normalized;
  }
  return null;
}

export function parseEmbedTheme(raw: string | null | undefined): EmbedTheme | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "light" || normalized === "dark") {
    return normalized;
  }
  return null;
}

export function parseEmbedDiagramFlag(
  raw: string | null | undefined
): boolean | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "off") {
    return false;
  }
  return null;
}

export type EmbedToParentMessage =
  | { type: "dripview:ready"; version: 1 }
  | { type: "dripview:wasmReady"; version: 1 }
  | {
      type: "dripview:fileOpened";
      version: 1;
      fileName: string;
      tables: string[];
    }
  | {
      type: "dripview:error";
      version: 1;
      message: string;
      fileName?: string;
    };

export type ParentToEmbedMessage =
  | {
      type: "dripview:openFile";
      fileName: string;
      bytes: Uint8Array | ArrayBuffer | ArrayBufferView;
      table?: string;
    }
  | {
      type: "dripview:openUrl";
      url: string;
      table?: string;
    }
  | {
      type: "dripview:theme";
      theme: EmbedTheme;
    };

export type PlaygroundToWorkerMessage =
  | { kind: "initWasm"; wasmUrl: string }
  | {
      kind: "openFile";
      fileName: string;
      bytes: Uint8Array;
      history?: string[];
      initialTable?: string;
    }
  | {
      kind: "openRemoteUrl";
      rawUri: string;
      history?: string[];
      initialTable?: string;
    }
  | { kind: "attachFile"; fileName: string; bytes: Uint8Array }
  | { kind: "attachRemoteUrl"; rawUri: string }
  | { kind: "reloadFile"; fileName: string; bytes: Uint8Array }
  | { kind: "uiMessage"; msg: ExtensionMessage };

export type WorkerToPlaygroundMessage =
  | { kind: "uiMessage"; msg: WebviewIncomingMessage }
  | { kind: "requestReload" }
  | { kind: "requestAttachFile" }
  | {
      kind: "saveExport";
      format: "csv" | "parquet" | "json";
      defaultFileName: string;
      bytes: Uint8Array;
    }
  | {
      kind: "saveImage";
      defaultFileName: string;
      mime: string;
      bytes: Uint8Array;
    }
  | { kind: "writeClipboard"; text: string }
  | { kind: "saveHistory"; history: string[] }
  | { kind: "notify"; level: "info" | "warn" | "error"; message: string }
  | { kind: "fileOpened"; fileName: string; tables: string[] }
  | { kind: "fileError"; message: string; fileName?: string }
  | { kind: "wasmReady" };
