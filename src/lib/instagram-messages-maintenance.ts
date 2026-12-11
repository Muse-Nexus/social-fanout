import type { ApiKeyStore } from "./api-key-store.js";
import type { ConnectionsStore } from "./connections-store.js";
import type { InstagramMessagesOperationStore } from "./instagram-messages-operation-store.js";
import {
  InstagramMessagesRenewalError,
  INSTAGRAM_MESSAGES_TOKEN_REFRESH_SKEW_MS,
  hasInstagramMessagesRenewalSource,
  resolveInstagramMessagesCredentials,
} from "../providers/instagram-messages-refresh.js";
import { parseInstagramMessagesConnectionCredentials } from "../providers/instagram-messages.js";

export type InstagramMessagesMaintenanceOptions = {
  connectionsStore: ConnectionsStore;
  operationStore: InstagramMessagesOperationStore;
  apiKeyStore: Pick<ApiKeyStore, "list" | "listFingerprints">;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxPerRun?: number;
  maxScanPerRun?: number;
  offset?: number;
  shouldStop?: () => boolean;
};

/** Sequential, bounded renewal of the earliest-expiring owned Messages grants. */
export async function runInstagramMessagesMaintenance(options: InstagramMessagesMaintenanceOptions): Promise<{
  scanned: number; maintained: number; reconnectRequired: number; unavailable: number; nextOffset: number;
}> {
  const result = { scanned: 0, maintained: 0, reconnectRequired: 0, unavailable: 0, nextOffset: 0 };
  if (!options.connectionsStore.listByProvider) return result;
  const at = (options.now ?? Date.now)();
  const rows = (await options.connectionsStore.listByProvider("instagram_messages"))
    .filter((row) => {
      const grant = parseInstagramMessagesConnectionCredentials(row.credentials);
      return grant && hasInstagramMessagesRenewalSource(row.credentials) &&
        (grant.messagesExpiresAt === undefined ||
          grant.messagesExpiresAt <= at + INSTAGRAM_MESSAGES_TOKEN_REFRESH_SKEW_MS);
    })
    .sort((left, right) =>
      (parseInstagramMessagesConnectionCredentials(left.credentials)?.messagesExpiresAt ?? 0) -
      (parseInstagramMessagesConnectionCredentials(right.credentials)?.messagesExpiresAt ?? 0) ||
      left.id.localeCompare(right.id));
  if (rows.length === 0) return result;
  const keys = await options.apiKeyStore.list();
  const ownerByFingerprint = new Map<string, string>();
  for (const owner of new Set(keys.map((key) => key.userId).filter((id): id is string => Boolean(id)))) {
    for (const fingerprint of await options.apiKeyStore.listFingerprints(owner)) {
      ownerByFingerprint.set(fingerprint, owner);
    }
  }
  const limit = Math.max(1, Math.min(100, Math.floor(options.maxPerRun ?? 100)));
  const ownedRows = rows.filter((row) => ownerByFingerprint.has(row.apiKeyId));
  if (ownedRows.length === 0) return result;
  const scanLimit = Math.max(1, Math.min(1000, Math.floor(options.maxScanPerRun ?? 1000)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0)) % ownedRows.length;
  let attempts = 0;
  for (let index = 0; index < Math.min(scanLimit, ownedRows.length); index++) {
    if (options.shouldStop?.()) break;
    const row = ownedRows[(offset + index) % ownedRows.length]!;
    result.scanned++;
    const owner = ownerByFingerprint.get(row.apiKeyId);
    const credentials = parseInstagramMessagesConnectionCredentials(row.credentials);
    if (!owner || credentials?.useCase !== "messages" ||
      credentials.messagesGrantState !== "active") continue;
    const isOwnerActive = async () =>
      !options.shouldStop?.() && (await options.apiKeyStore.listFingerprints(owner)).includes(row.apiKeyId);
    let reservation;
    try {
      if (!(await isOwnerActive())) continue;
      const gate = await options.operationStore.claim({
        connectionId: row.id,
        operation: "activation",
        expectedApiKeyFingerprint: row.apiKeyId,
      });
      if (gate.kind !== "claimed") continue;
      reservation = gate.reservation;
      attempts++;
      await resolveInstagramMessagesCredentials({
        connectionId: row.id,
        expectedApiKeyId: row.apiKeyId,
        expectedInstagramUserId: credentials.instagramUserId,
        connectionsStore: options.connectionsStore,
        operationStore: options.operationStore,
        reservation,
        apiVersion: options.apiVersion,
        fetchImpl: options.fetchImpl,
        now: options.now,
        timeoutMs: options.timeoutMs,
        isOwnerActive,
        shouldStop: options.shouldStop,
      });
      result.maintained++;
    } catch (error) {
      if (error instanceof InstagramMessagesRenewalError && error.reason === "reconnect_required") {
        result.reconnectRequired++;
      } else {
        result.unavailable++;
      }
    } finally {
      if (reservation) {
        try { await options.operationStore.release(reservation); }
        catch { result.unavailable++; }
      }
    }
    if (attempts >= limit) break;
  }
  // A busy prefix or repeated transient failures must not monopolize future
  // passes. Successful-only passes start again at earliest expiry because
  // their renewed/reconnect-required rows have left the due set.
  const scanExhausted = attempts < limit && result.scanned === scanLimit;
  const unavailableBudgetExhausted = attempts >= limit && result.unavailable > 0;
  if ((scanExhausted || unavailableBudgetExhausted) && result.scanned < ownedRows.length) {
    result.nextOffset = (offset + result.scanned) % ownedRows.length;
  }
  return result;
}
