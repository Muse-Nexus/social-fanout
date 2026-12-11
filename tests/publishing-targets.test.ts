import { createHmac } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  createPinterestProvider,
  createProviderRegistry,
  createRegistryAdapter,
} from "../src/providers/index.js";

function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

describe("GET /v1/connections/:id/targets", () => {
  it("returns live safe Pinterest Boards only to the owning API key", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "pinterest",
      handle: "pin-human",
      credentials: { accessToken: "pin-access" },
    });
    const fetchImpl = vi.fn(async () =>
      Response.json({
        items: [
          { id: "111222333", name: "Launches", privacy: "SECRET" },
          {
            id: "444555666",
            name: "Product",
            privacy: "PUBLIC",
            owner: { username: "brand_owner" },
          },
          { id: "777888999", name: "Unknown visibility" },
        ],
      }),
    );
    const pinterest = createPinterestProvider({
      appId: "pin-app",
      appSecret: "pin-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [pinterest] });
    const app = createApp({
      apiKeys: ["test-key", "other-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const response = await request(app)
      .get(`/v1/connections/${connection.id}/targets`)
      .set("x-api-key", "test-key")
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      targets: [
        {
          id: "444555666",
          name: "Product",
          ownerUsername: "brand_owner",
        },
      ],
    });
    expect(JSON.stringify(response.body)).not.toContain("pin-access");
    expect(JSON.stringify(response.body)).not.toContain("SECRET");
    expect(JSON.stringify(response.body)).not.toContain("Unknown visibility");
    expect(response.headers["cache-control"]).toBe("no-store, max-age=0");
    expect(response.headers.pragma).toBe("no-cache");

    await request(app)
      .get(`/v1/connections/${connection.id}/targets`)
      .set("x-api-key", "other-key")
      .expect(404);
  });

  it("verifies an immediate Pinterest Pin only for the connection owner", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "pinterest",
      handle: "pin-human",
      credentials: {
        accessToken: "pin-access",
        refreshToken: "pin-refresh",
      },
    });
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toEqual({ Authorization: "Bearer pin-access" });
      return Response.json({
        id: "654321654321654321",
        board_id: "123456123456123456",
        board_owner: { username: "MuseNexus" },
        is_owner: true,
        title: "SocialFanout Standard access verification",
        description:
          "Published through SocialFanout after Pinterest Standard access approval.",
        link: "https://socialfanout.com/",
        media: { media_type: "image" },
      });
    });
    const pinterest = createPinterestProvider({
      appId: "pin-app",
      appSecret: "pin-secret",
      redirectUri: "https://api.example.com/v1/oauth/callback",
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [pinterest] });
    const app = createApp({
      apiKeys: ["test-key", "other-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });
    const path =
      `/v1/connections/${connection.id}/pinterest/pins/` +
      "654321654321654321/verify";
    const body = {
      expectedBoardId: "123456123456123456",
      expectedOwnerUsername: "musenexus",
      expectedTitle: "SocialFanout Standard access verification",
      expectedDescription:
        "Published through SocialFanout after Pinterest Standard access approval.",
    };

    await request(app)
      .post(path)
      .set("x-api-key", "other-key")
      .send(body)
      .expect(404);
    await request(app)
      .post(path)
      .set("x-api-key", "test-key")
      .send({ ...body, expectedBoardId: "not-a-board" })
      .expect(400);
    expect(fetchImpl).not.toHaveBeenCalled();

    const response = await request(app)
      .post(path)
      .set("x-api-key", "test-key")
      .send(body)
      .expect(200);

    expect(response.body.ok).toBe(true);
    expect(response.body.requestCount).toBe(1);
    expect(response.body.proofScope).toBe("metadata_only");
    expect(response.body.requiresNativeImageVerification).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(response.body)).not.toContain("pin-access");
    expect(JSON.stringify(response.body)).not.toContain("pin-refresh");
    expect(response.headers["cache-control"]).toBe("no-store, max-age=0");

    const mismatch = await request(app)
      .post(path)
      .set("x-api-key", "test-key")
      .send({ ...body, expectedTitle: "Wrong title" })
      .expect(409);
    expect(mismatch.body.ok).toBe(false);
    expect(mismatch.body.matches.title).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
