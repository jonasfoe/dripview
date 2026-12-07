import { DuckDBInstance } from "@duckdb/node-api";
import type { DuckDBExtensionName } from "./duckdbExtensions";

let sharedInstancePromise: Promise<DuckDBInstance> | null = null;
let sharedInstance: DuckDBInstance | null = null;
const sharedLoadedExtensions = new Set<DuckDBExtensionName>();
let internalAliasSeq = 0;

/**
 * Lazily acquire the extension-host-wide shared in-memory `DuckDBInstance`.
 * Uses DuckDB's default auto thread/memory settings so one scheduler and
 * extension cache serve all tabs without spawning ~79 OS threads per open file.
 */
export async function getSharedDuckDBInstance(): Promise<DuckDBInstance> {
  if (sharedInstance) {
    return sharedInstance;
  }
  if (!sharedInstancePromise) {
    sharedInstancePromise = DuckDBInstance.create()
      .then((inst) => {
        sharedInstance = inst;
        return inst;
      })
      .catch((err) => {
        sharedInstancePromise = null;
        sharedInstance = null;
        throw err;
      });
  }
  return sharedInstancePromise;
}

export function getSharedLoadedExtensions(): Set<DuckDBExtensionName> {
  return sharedLoadedExtensions;
}

export function allocateInternalAlias(prefix = "dv"): string {
  internalAliasSeq += 1;
  return `__${prefix}_${internalAliasSeq}`;
}

export function closeSharedDuckDBInstance(): void {
  const inst = sharedInstance;
  sharedInstance = null;
  sharedInstancePromise = null;
  sharedLoadedExtensions.clear();
  if (inst) {
    try {
      inst.closeSync();
    } catch {
      /* already closed */
    }
  }
}
