import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  createBlueskyProvider,
  createMetaProvider,
  createProviderRegistry,
  createRegistryAdapter,
} from "../src/providers/index.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import type {
  MetaConnectionCredentials,
  MetaPublishAdapter,
} from "../src/providers/meta-live.js";

const META_PAGES_CREDENTIALS = {
  userAccessToken: "long-lived",
  pages: [
    {
      id: "111",
      name: "Page A",
      accessToken: "tok-a-SECRET",
      instagramBusinessAccount: { id: "ig-a", username: "page_a_ig" },
    },
    { id: "222", name: "Page B", accessToken: "tok-b-SECRET" },
  ],
  defaultPageId: "222",
};

describe("GET /v1/connections/:id/pages", () => {
  function buildApp() {
    const registry = createProviderRegistry({
      providers: [createMetaProvider(), createBlueskyProvider()],
    });
    const store = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });
    return { app, store };
  }

  async function createMetaConnection(
    store: ReturnType<typeof createMemoryConnectionsStore>,
  ) {
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "meta",
      handle: "Sample Person",
      credentials: META_PAGES_CREDENTIALS,
    });
    return connection.id;
  }

  it("returns safe page metadata (id, name, IG, default) without leaking tokens", async () => {
    const { app, store } = buildApp();
    const id = await createMetaConnection(store);

    const res = await request(app)
      .get(`/v1/connections/${id}/pages`)
      .set("Authorization", "Bearer test-key")
      .expect(200);

    expect(res.body).toEqual({
      ok: true,
      defaultPageId: "222",
      pages: [
        {
          id: "111",
          name: "Page A",
          hasInstagram: true,
          instagramUsername: "page_a_ig",
          isDefault: false,
        },
        { id: "222", name: "Page B", hasInstagram: false, isDefault: true },
      ],
    });
    // Page access tokens must never be exposed.
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
  });

  it("returns 400 for a non-Meta connection", async () => {
    const { app } = buildApp();
    const created = await request(app)
      .post("/v1/connections")
      .set("Authorization", "Bearer test-key")
      .send({
        provider: "bluesky",
        handle: "you.bsky.social",
        credentials: {
          identifier: "you.bsky.social",
          appPassword: "abcd-efgh-ijkl-mnop",
        },
      })
      .expect(201);

    const res = await request(app)
      .get(`/v1/connections/${created.body.connection.id}/pages`)
      .set("Authorization", "Bearer test-key")
      .expect(400);
    expect(res.body.error.code).toBe("not_supported");
  });

  it("returns 404 for an unknown connection id", async () => {
    const { app } = buildApp();
    const res = await request(app)
      .get("/v1/connections/does-not-exist/pages")
      .set("Authorization", "Bearer test-key")
      .expect(404);
    expect(res.body.error.code).toBe("not_found");
  });
});

describe("POST /v1/publish platform=meta forwards pageId to both legs", () => {
  it("publishes to the selected Page (and its linked IG) instead of the default", async () => {
    const fixedCreds: MetaConnectionCredentials = {
      userAccessToken: "u",
      pages: [
        {
          id: "page-a",
          name: "A",
          accessToken: "tok-a",
          instagramBusinessAccount: { id: "ig-a", username: "a_ig" },
        },
        {
          id: "page-b",
          name: "B",
          accessToken: "tok-b",
          instagramBusinessAccount: { id: "ig-b", username: "b_ig" },
        },
      ],
      defaultPageId: "page-a",
      igAccountId: "ig-a",
    };
    const publishAdapter: MetaPublishAdapter = {
      publishFacebookPagePost: vi.fn().mockResolvedValue({ id: "page-b_1" }),
      publishInstagramPost: vi.fn().mockResolvedValue({ id: "ig-b_1" }),
    };
    const meta = createMetaProvider({
      appId: "a",
      appSecret: "s",
      redirectUri: "https://example.test/cb",
      resolveCredentials: async () => fixedCreds,
      publishAdapter,
    });
    const registry = createProviderRegistry({ providers: [meta] });
    const store = createMemoryConnectionsStore();
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const created = await store.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "meta",
      handle: "Mark",
      credentials: { userAccessToken: "u", pages: fixedCreds.pages },
    });
    const id = created.id;

    const res = await request(app)
      .post("/v1/publish")
      .set("Authorization", "Bearer test-key")
      .send({
        platform: "meta",
        accountId: id,
        connectionId: id,
        pageId: "page-b",
        text: "hello pages",
        mediaUrls: ["https://example.com/x.jpg"],
      })
      .expect(200);

    expect(res.body.summary).toMatchObject({ requested: 2, succeeded: 2 });
    expect(publishAdapter.publishFacebookPagePost).toHaveBeenCalledWith(
      expect.objectContaining({ pageId: "page-b", pageAccessToken: "tok-b" }),
    );
    expect(publishAdapter.publishInstagramPost).toHaveBeenCalledWith(
      expect.objectContaining({ igAccountId: "ig-b", pageAccessToken: "tok-b" }),
    );
  });
});
