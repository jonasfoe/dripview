import * as crypto from "crypto";
import type { RemoteConnectionParams } from "./dataProvider";

interface PendingCredentialRequest {
  resolve: (params: RemoteConnectionParams | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingRequests = new Map<string, PendingCredentialRequest>();

/**
 * Create a single-use, short-lived credential handoff request ID so a trusted
 * connection provider (DripDB) can push credentials directly to DripView
 * without returning passwords over a public pull API.
 */
export function createCredentialRequest(timeoutMs = 5000): {
  requestId: string;
  promise: Promise<RemoteConnectionParams | null>;
  cancel: () => void;
} {
  const requestId = crypto.randomBytes(16).toString("hex");
  let settled = false;

  let resolveOuter!: (params: RemoteConnectionParams | null) => void;
  const promise = new Promise<RemoteConnectionParams | null>((resolve) => {
    resolveOuter = resolve;
  });

  const finish = (params: RemoteConnectionParams | null) => {
    if (settled) return;
    settled = true;
    const entry = pendingRequests.get(requestId);
    if (entry) {
      clearTimeout(entry.timer);
      pendingRequests.delete(requestId);
    }
    resolveOuter(params);
  };

  const timer = setTimeout(() => finish(null), timeoutMs);
  timer.unref?.();

  pendingRequests.set(requestId, {
    resolve: finish,
    timer,
  });

  return {
    requestId,
    promise,
    cancel: () => finish(null),
  };
}

/**
 * Receive credentials pushed by DripDB for an active single-use `requestId`.
 * Returns `false` (and discards `params`) for unknown or expired request IDs.
 */
export function receiveConnectionParams(
  requestId: string,
  params: RemoteConnectionParams
): boolean {
  if (typeof requestId !== "string" || !requestId || !params) {
    return false;
  }
  const entry = pendingRequests.get(requestId);
  if (!entry) {
    return false;
  }
  entry.resolve(params);
  return true;
}
