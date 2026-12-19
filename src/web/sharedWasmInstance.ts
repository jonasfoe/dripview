import type * as duckdb from "@duckdb/duckdb-wasm/browser-blocking";
import * as vscode from "vscode";
import { allocateWebInternalId, instantiateWasmFromUrl } from "./wasmRuntime";

export { allocateWebInternalId };

let sharedDb: duckdb.DuckDBBindings | null = null;
let sharedDbPromise: Promise<duckdb.DuckDBBindings> | null = null;

/**
 * Lazily acquire the Web Extension Host's single shared DuckDB-Wasm instance.
 * Runs inside VS Code's persistent Web Worker Extension Host so switching tabs
 * (including preview tabs) reuses the compiled WASM module and extension cache.
 */
export async function getSharedWasmDuckDB(
  extensionUri: vscode.Uri
): Promise<duckdb.DuckDBBindings> {
  if (sharedDb) {
    return sharedDb;
  }
  if (!sharedDbPromise) {
    sharedDbPromise = (async () => {
      const wasmUri = vscode.Uri.joinPath(
        extensionUri,
        "dist",
        "web",
        "wasm",
        "duckdb-eh.wasm"
      );

      let db: duckdb.DuckDBBindings | null = null;
      if (wasmUri.scheme === "http" || wasmUri.scheme === "https") {
        try {
          db = await instantiateWasmFromUrl(wasmUri.toString(true));
        } catch {
          // Fall back to reading raw bytes via workspace.fs below.
        }
      }

      if (!db) {
        const wasmBytes = await vscode.workspace.fs.readFile(wasmUri);
        const copy = new Uint8Array(wasmBytes.byteLength);
        copy.set(wasmBytes);
        const blobUrl = URL.createObjectURL(
          new Blob([copy], { type: "application/wasm" })
        );
        try {
          db = await instantiateWasmFromUrl(blobUrl);
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
      }

      sharedDb = db;
      return db;
    })().catch((err) => {
      sharedDbPromise = null;
      sharedDb = null;
      throw err;
    });
  }
  return sharedDbPromise;
}

export function isSharedWasmDuckDBReady(): boolean {
  return sharedDb !== null;
}

export function resetSharedWasmDuckDB(): void {
  sharedDb = null;
  sharedDbPromise = null;
}
