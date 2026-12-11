import type { ConnectionsStore } from "./connections-store.js";
import {
  hasInstagramCommentsOAuthReceipt,
  parseInstagramConnectionCredentials,
  resolveInstagramCommentsAccessToken,
} from "../providers/instagram.js";

export type InstagramCommentsMaintenanceOptions = {
  connectionsStore: ConnectionsStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export async function runInstagramCommentsMaintenance(
  options: InstagramCommentsMaintenanceOptions,
): Promise<{ scanned: number; maintained: number; reconnectRequired: number }> {
  if (!options.connectionsStore.listByProvider) {
    return { scanned: 0, maintained: 0, reconnectRequired: 0 };
  }
  const rows =
    await options.connectionsStore.listByProvider("instagram_comments");
  let maintained = 0;
  let reconnectRequired = 0;
  for (const row of rows) {
    const credentials = parseInstagramConnectionCredentials(row.credentials);
    if (
      !credentials ||
      credentials.commentsGrantState === "pending" ||
      !hasInstagramCommentsOAuthReceipt(credentials)
    ) {
      continue;
    }
    if (credentials.commentsGrantState === "reconnect_required") {
      reconnectRequired += 1;
      continue;
    }
    if (credentials.commentsGrantState !== "active") continue;
    if (
      typeof credentials.commentsExpiresAt !== "number" ||
      !Number.isFinite(credentials.commentsExpiresAt)
    ) {
      await markReconnectRequired(options.connectionsStore, row.id);
      reconnectRequired += 1;
      continue;
    }
    try {
      const token = await resolveInstagramCommentsAccessToken(
        row.credentials,
        row.id,
        {
          connectionsStore: options.connectionsStore,
          fetchImpl: options.fetchImpl,
          now: options.now,
        },
      );
      if (token) maintained += 1;
      else {
        await markReconnectRequired(options.connectionsStore, row.id);
        reconnectRequired += 1;
      }
    } catch {
      await markReconnectRequired(options.connectionsStore, row.id);
      reconnectRequired += 1;
    }
  }
  return { scanned: rows.length, maintained, reconnectRequired };
}

async function markReconnectRequired(
  connectionsStore: ConnectionsStore,
  connectionId: string,
): Promise<void> {
  if (!connectionsStore.updateCredentials) return;
  await connectionsStore.updateCredentials(connectionId, {
    commentsGrantState: "reconnect_required",
  });
}
