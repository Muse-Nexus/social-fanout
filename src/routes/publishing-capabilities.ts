import { Router } from "express";
import type { Connection, ConnectionsStore, PublicConnection } from "../lib/connections-store.js";
import type { RuntimeStore } from "../lib/runtime-store.js";
import type { ProviderRegistry } from "../providers/types.js";
import { resolveProviderReadiness, type ProviderReadinessOverrides, type ProviderReadinessNoteOverrides } from "../providers/readiness.js";

export type PublishingCapabilitiesRouterOptions = {
  connectionsStore: ConnectionsStore;
  runtimeStore: RuntimeStore;
  providerRegistry?: ProviderRegistry;
  strictPublishEnabled?: boolean;
  readinessOverrides?: ProviderReadinessOverrides;
  readinessNotes?: ProviderReadinessNoteOverrides;
};

// A timestamp is stored metadata, never a token validation or refresh attempt.
function credentialState(connection: PublicConnection | Connection): "not_checked" | "unknown" | "expired" | "not_expired" {
  if (!("credentials" in connection)) return "not_checked";
  const value = connection.credentials.expiresAt;
  const expiry = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(expiry)) return "unknown";
  return expiry <= Date.now() ? "expired" : "not_expired";
}

export function createPublishingCapabilitiesRouter(options: PublishingCapabilitiesRouterOptions): Router {
  const router = Router();
  router.get("/v1/publishing/capabilities", async (request, response) => {
    response.set("Cache-Control", "no-store");
    const owner = request.apiKeyFingerprint;
    if (!owner) return response.status(401).json({ ok: false, error: { code: "unauthorized", message: "API key required." } });
    const store = options.runtimeStore;
    const durableStoreConfigured = store.strictPublishDurable === true && !!store.claimStrictPublish && !!store.getStrictPublish && !!store.finishStrictPublish && !!store.markStrictUsageRecorded;
    const configurationEnabled = options.strictPublishEnabled === true;
    const enabled = configurationEnabled && durableStoreConfigured;
    try {
      // One owner-scoped snapshot. Never pair a public row with an ownerless
      // credential read; the connection might be rebound between those reads.
      const snapshots = options.connectionsStore.listManyWithCredentials
        ? await options.connectionsStore.listManyWithCredentials([owner])
        : await options.connectionsStore.list(owner);
      const connections = snapshots.filter((c) => c.apiKeyId === owner && c.status === "active").map((connection) => {
        const provider = options.providerRegistry?.get(connection.provider);
        const descriptor = provider?.descriptor;
        const declared = descriptor?.capabilities.publishing;
        const platforms = declared ?? [];
        const publishingStatus = declared ? (declared.length ? "implemented" : "not_supported")
          : descriptor?.capabilities.platforms.length === 0 ? "not_supported" : "unknown";
        const readiness = descriptor ? resolveProviderReadiness(descriptor, { overrides: options.readinessOverrides, notes: options.readinessNotes }) : null;
        const health = credentialState(connection);
        const strictSupported = !!descriptor?.capabilities.strictPublish && !!provider?.publishStrictPost;
        const issues: Array<{ code: string; message: string }> = [];
        if (!descriptor) issues.push({ code: "provider_unregistered", message: "The stored provider is not registered in this runtime; its publishing contract is unknown." });
        if (descriptor && !descriptor.configured) issues.push({ code: "provider_unconfigured", message: "The provider is not configured in this runtime." });
        if (publishingStatus === "unknown") issues.push({ code: "publishing_contract_unknown", message: "No implemented publishing contract is declared for this provider." });
        if (publishingStatus === "not_supported") issues.push({ code: "publishing_not_supported", message: "This connection has no post publishing surface; it may support other operations." });
        if (readiness && readiness.status !== "production") issues.push({ code: "provider_readiness_restricted", message: "Provider configuration metadata reports restricted or unavailable access; this is not a fresh account approval check." });
        if (health === "expired") issues.push({ code: "stored_expiry_elapsed", message: "The stored expiry has elapsed. Refresh or reconnect may be required; no live validation was performed." });
        if (strictSupported && !request.apiKeyRecordId) issues.push({ code: "strict_durable_api_key_required", message: "Strict publishing requires a stored API key." });
        // Deliberate allowlist: never return credentials, owner fingerprints,
        // arbitrary brandMetadata, or provider account discovery responses.
        return {
          connectionId: connection.id, provider: connection.provider, handle: connection.handle,
          ...(connection.brandLabel ? { brandLabel: connection.brandLabel } : {}), connectionVersion: connection.updatedAt,
          configured: descriptor?.configured ?? null,
          readiness: readiness ? { status: readiness.status, label: readiness.label, ...(readiness.note ? { note: readiness.note } : {}), ...(readiness.blocker ? { blocker: readiness.blocker } : {}), basis: "configuration_metadata", liveVerified: false } : null,
          storedHealth: { status: connection.status, credentialState: health, basis: "stored_metadata", liveVerified: false },
          publishing: { status: publishingStatus, platforms },
          strict: { supported: strictSupported, enabled: strictSupported && !!descriptor?.configured && enabled && !!request.apiKeyRecordId && !!options.connectionsStore.listManyWithCredentials, capability: descriptor?.capabilities.strictPublish ?? null },
          issues,
        };
      });
      return response.json({
        ok: true, contract: "publishing-capabilities-v1", scope: "active_owned_connections", providerRequestsMade: false,
        notes: {
          availability: "Implemented formats and configuration metadata do not prove provider approval, current permissions, account availability, quota, native visibility or delivery.",
          textLimit: "null means no local text limit is declared by this contract; it does not mean unlimited.",
          request: "POST /v1/publish requires platform, accountId and text. Only single-destination TikTok draft uploads accept empty text. Use connectionId for an owned social connection. Format IDs describe adapter paths; they are not a mediaType request field.",
          scheduling: "server_queue means the service queues future work; it does not promise provider-native scheduling or a final publication receipt.",
        },
        strict: { configurationEnabled, durableStoreConfigured, enabled }, connections,
      });
    } catch {
      return response.status(503).json({ ok: false, error: { code: "publishing_capabilities_unavailable", message: "Owned connection capabilities could not be read. No provider request was made." } });
    }
  });
  return router;
}
