import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import { createMemoryInstagramMessagesOperationStore } from "../src/lib/instagram-messages-operation-store.js";
import { createInstagramMessagesProvider, createProviderRegistry, createRegistryAdapter } from "../src/providers/index.js";
import { INSTAGRAM_MESSAGES_OAUTH_SCOPES } from "../src/providers/instagram-messages.js";

const KEY = "shared-messages-disconnect-key";
const OWNER = fingerprintApiKey(KEY);
const OTHER = "other-key";
function credentials(token: string, account = "shared-account") {
  return {
    messagesAccessToken: token,
    messagesExpiresAt: Date.now() + 86400000,
    userId: "messages-app-user", appScopedUserId: "messages-app-user",
    instagramUserId: account,
    messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES],
    messagesGrantedViaOAuth: true, messagesGrantState: "active", useCase: "messages",
  };
}

describe("Instagram Messages shared subscription disconnect recovery", () => {
  it.each(["rejected", "outcome_unknown", "network"] as const)(
    "retains deletion state after %s restoration and repairs on a later request",
    async (failure) => {
      const connectionsStore = createMemoryConnectionsStore();
      const engagementStore = createMemoryEngagementStore();
      const operationStore = createMemoryInstagramMessagesOperationStore({ connectionsStore });
      const leaving = await connectionsStore.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "leaving", credentials: credentials("leaving-token") });
      let otherId = "";
      const ingest = async (id: string, owner: string) => engagementStore.ingest({ connectionId: id, apiKeyFingerprint: owner, provider: "instagram_messages", platform: "instagram", eventType: "message", externalId: "same-message", pageId: "shared-account", raw: {} });
      await ingest(leaving.id, OWNER);
      const calls: Array<{ method: string; authorization: string }> = [];
      let repairSucceeds = false;
      const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ method, authorization: new Headers(init?.headers).get("Authorization") ?? "" });
        if (method === "DELETE") {
          // The other key has completed its subscribe before this DELETE lands.
          const other = await connectionsStore.create({ apiKeyId: OTHER, provider: "instagram_messages", handle: "joining", credentials: credentials("joining-token") });
          otherId = other.id;
          await ingest(other.id, OTHER);
          return Response.json({ success: true });
        }
        if (repairSucceeds) return Response.json({ success: true });
        if (failure === "network") throw new Error("synthetic transport failure");
        return Response.json({ error: { message: "synthetic rejection" } }, { status: failure === "rejected" ? 400 : 503 });
      }) as typeof fetch;
      const providers = createProviderRegistry({ providers: [createInstagramMessagesProvider()] });
      const buildApp = () => createApp({ apiKeys: [KEY], adapter: createRegistryAdapter(providers), providerRegistry: providers, connectionsStore, engagementStore, instagramMessagesOperationStore: operationStore, instagramMessagesOAuth: { fetchImpl } });
      const disconnect = (app: ReturnType<typeof createApp>) => request(app).delete(`/v1/connections/${leaving.id}`).set("x-api-key", KEY);
      await disconnect(buildApp()).expect(503);
      expect(await connectionsStore.getCredentials(leaving.id)).toMatchObject({ messagesAccessToken: "leaving-token" });
      expect(await connectionsStore.getCredentials(otherId)).toMatchObject({ messagesAccessToken: "joining-token", messagesGrantState: "active" });
      expect(await engagementStore.list(OWNER)).toHaveLength(1);
      expect(await engagementStore.list(OTHER)).toHaveLength(1);
      // Reconstruct the app with the same stores: recovery must not depend on
      // request-local memory, or short-circuit merely because a holder exists.
      await disconnect(buildApp()).expect(503);
      repairSucceeds = true;
      await disconnect(buildApp()).expect(200);
      expect(calls.map((c) => c.method)).toEqual(["DELETE", "POST", "POST", "POST"]);
      expect(calls.slice(1).every((c) => c.authorization === "Bearer joining-token")).toBe(true);
      expect(await connectionsStore.getCredentials(leaving.id)).toBeUndefined();
      expect(await engagementStore.list(OWNER)).toHaveLength(0);
      expect(await connectionsStore.getCredentials(otherId)).toBeDefined();
      expect(await engagementStore.list(OTHER)).toHaveLength(1);
    },
  );

  it.each([true, false])("keeps provider effects scoped when same-account holder is %s", async (sameAccount) => {
    const connectionsStore = createMemoryConnectionsStore();
    const leaving = await connectionsStore.create({ apiKeyId: OWNER, provider: "instagram_messages", handle: "leaving", credentials: credentials("leaving-token") });
    const other = await connectionsStore.create({ apiKeyId: OTHER, provider: "instagram_messages", handle: "other", credentials: credentials("other-token", sameAccount ? "shared-account" : "unrelated-account") });
    const calls: Array<{ method: string; authorization: string }> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("Authorization") ?? "" });
      return Response.json({ success: true });
    }) as typeof fetch;
    const providers = createProviderRegistry({ providers: [createInstagramMessagesProvider()] });
    const app = createApp({ apiKeys: [KEY], adapter: createRegistryAdapter(providers), providerRegistry: providers, connectionsStore, engagementStore: createMemoryEngagementStore(), instagramMessagesOAuth: { fetchImpl } });
    await request(app).delete(`/v1/connections/${leaving.id}`).set("x-api-key", KEY).expect(200);
    expect(calls).toEqual([{ method: sameAccount ? "POST" : "DELETE", authorization: sameAccount ? "Bearer other-token" : "Bearer leaving-token" }]);
    expect(await connectionsStore.getCredentials(other.id)).toBeDefined();
  });
});
