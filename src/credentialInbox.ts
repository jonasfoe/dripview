import { createCredentialInbox } from "./credentialInboxCore";
import type { RemoteConnectionParams } from "./dataProvider";

const inbox = createCredentialInbox<RemoteConnectionParams>();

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
  return inbox.createCredentialRequest(timeoutMs);
}

/**
 * Receive credentials pushed by DripDB for an active single-use `requestId`.
 * Returns `false` (and discards `params`) for unknown or expired request IDs.
 */
export function receiveConnectionParams(
  requestId: string,
  params: RemoteConnectionParams
): boolean {
  return inbox.receiveConnectionParams(requestId, params);
}
