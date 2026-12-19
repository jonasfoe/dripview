import * as duckdb from "@duckdb/duckdb-wasm/browser-blocking";

let internalSeq = 0;

/**
 * Instantiate a DuckDB-Wasm instance from a WASM module URL (HTTP(S) or Blob URL).
 * Runs with the single-threaded browser-blocking runtime so no COOP/COEP headers are required.
 */
export async function instantiateWasmFromUrl(
  wasmUrl: string
): Promise<duckdb.DuckDBBindings> {
  const bundles: duckdb.DuckDBBundles = {
    eh: { mainModule: wasmUrl, mainWorker: "" },
    mvp: { mainModule: wasmUrl, mainWorker: "" },
  };
  const db = await duckdb.createDuckDB(
    bundles,
    new duckdb.VoidLogger(),
    duckdb.BROWSER_RUNTIME
  );
  await db.instantiate(() => {});
  db.open({
    filesystem: {
      allowFullHTTPReads: true,
    },
  });
  return db;
}

export function allocateWebInternalId(prefix = "dv"): string {
  internalSeq += 1;
  return `__${prefix}_${internalSeq}`;
}
