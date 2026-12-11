import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { INSTAGRAM_COMMENTS_OAUTH_SCOPES } from "../src/providers/instagram.js";
import { FACEBOOK_COMMENTS_OAUTH_SCOPES } from "../src/providers/facebook-engagement.js";
import { createTestAdapter } from "./helpers.js";

const KEY = "context-test-key";
const FP = fingerprintApiKey(KEY);
async function fixture(platform: "instagram" | "facebook" = "instagram", overrides: Record<string, unknown> = {}, fetcher?: typeof fetch) {
  const connectionsStore = createMemoryConnectionsStore();
  const engagementStore = createMemoryEngagementStore();
  const provider = platform + "_comments";
  const credentials = platform === "instagram" ? {
    accessToken: "secret", commentsAccessToken: "secret", commentsExpiresAt: Date.now() + 86400000,
    userId: "user", instagramUserId: "123", scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
    commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES], commentsGrantedViaOAuth: true,
    commentsGrantState: "active", useCase: "comments",
  } : {
    userId: "user", userAccessToken: "secret", expiresAt: new Date(Date.now()+86400000).toISOString(),
    scopes: [...FACEBOOK_COMMENTS_OAUTH_SCOPES], useCase: "comments", grantState: "active",
    pages: [{ id: "123", name: "Page", accessToken: "secret-page" }],
  };
  const connection = await connectionsStore.create({ apiKeyId: FP, provider, handle: "test", credentials });
  const event = await engagementStore.ingest({ provider, platform, eventType: "comment", externalId: "comment", parentExternalId: platform === "instagram" ? "456" : "123_456", pageId: "123", connectionId: connection.id, apiKeyFingerprint: FP, raw: {}, ...overrides });
  const fetchImpl = fetcher ?? vi.fn(async () => new Response(JSON.stringify({ id: "456", permalink: "https://www.instagram.com/p/ABC_123/?access_token=secret#fragment" }))) as typeof fetch;
  const app = createApp({ apiKeys: [KEY, "other-key"], adapter: createTestAdapter(), connectionsStore, engagementStore, instagramCommentsOAuth: { fetchImpl } });
  return { app, event: event!, fetchImpl, connectionsStore, connection };
}

describe("comment original-post context", () => {
  it("returns only a sanitized provider permalink, never secrets/raw data", async () => {
    const f = await fixture();
    const result = await request(f.app).get(`/v1/inbox/${f.event.id}/post`).set("x-api-key", KEY).expect(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.body).toEqual({ ok: true, post: { url: "https://www.instagram.com/p/ABC_123/", platform: "instagram" } });
    expect(f.fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(f.fetchImpl).mock.calls[0];
    expect(String(url)).toContain("/456?fields=id%2Cpermalink");
    expect(String(url)).not.toContain("secret");
    expect(init?.redirect).toBe("error");
  });
  it("cannot resolve another key's event", async () => {
    const f = await fixture();
    await request(f.app).get(`/v1/inbox/${f.event.id}/post`).set("x-api-key", "other-key").expect(404);
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it("does not offer parent posts for DMs", async () => {
    const f = await fixture("instagram", { eventType: "message" });
    await request(f.app).get(`/v1/inbox/${f.event.id}/post`).set("x-api-key", KEY).expect(409);
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it("rejects wrong Page ownership and malformed media IDs before fetch", async () => {
    for (const overrides of [{ pageId: "other" }, { parentExternalId: "../secret" }, { connectionId: "unowned" }]) {
      const f = await fixture("instagram", overrides);
      await request(f.app).get(`/v1/inbox/${f.event.id}/post`).set("x-api-key", KEY).expect(409);
      expect(f.fetchImpl).not.toHaveBeenCalled();
    }
  });
  it("builds Facebook link only from an owned Page's composite post ID", async () => {
    const f = await fixture("facebook");
    const result = await request(f.app).get(`/v1/inbox/${f.event.id}/post`).set("x-api-key", KEY).expect(200);
    expect(result.body.post.url).toBe("https://www.facebook.com/123/posts/456");
    expect(f.fetchImpl).not.toHaveBeenCalled();
    const other = await fixture("facebook", { parentExternalId: "999_456" });
    await request(other.app).get(`/v1/inbox/${other.event.id}/post`).set("x-api-key", KEY).expect(409);
  });
  it("rejects unsafe/non-post URLs and mismatched provider IDs", async () => {
    for (const body of [
      { id: "different", permalink: "https://www.instagram.com/p/ABC/" },
      { id: "456", permalink: "https://instagram.com.evil.test/p/ABC/" },
      { id: "456", permalink: "https://user:password@instagram.com/p/ABC/" },
      { id: "456", permalink: "javascript:alert(1)" },
      { id: "456", permalink: "https://instagram.com/direct/inbox/" },
    ]) {
      const f = await fixture("instagram", {}, vi.fn(async () => new Response(JSON.stringify(body))) as typeof fetch);
      const result = await request(f.app).get(`/v1/inbox/${f.event.id}/post`).set("x-api-key", KEY).expect(409);
      expect(JSON.stringify(result.body)).not.toContain("password");
    }
  });
  it("fails closed if credentials change while the provider read is in flight", async () => {
    let f: Awaited<ReturnType<typeof fixture>>;
    const fetcher = vi.fn(async () => {
      await f.connectionsStore.updateCredentials!(f.connection.id, { commentsGrantState: "reconnect_required" });
      return new Response(JSON.stringify({ id: "456", permalink: "https://instagram.com/p/ABC/" }));
    }) as typeof fetch;
    f = await fixture("instagram", {}, fetcher);
    await request(f.app).get(`/v1/inbox/${f.event.id}/post`).set("x-api-key", KEY).expect(409);
  });
});
