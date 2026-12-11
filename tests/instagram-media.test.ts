import { createHmac } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  createInstagramProvider,
  createProviderRegistry,
  createRegistryAdapter,
  INSTAGRAM_OAUTH_SCOPES,
} from "../src/providers/index.js";

function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

function publishingCredentials(): Record<string, unknown> {
  return {
    accessToken: "ig-secret-access-token",
    userId: "ig-app-user",
    appScopedUserId: "ig-app-user",
    instagramUserId: "17841400000000000",
    username: "samplecircus",
    scopes: [...INSTAGRAM_OAUTH_SCOPES],
    expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    useCase: "publishing",
    publishingGrantedViaOAuth: true,
    publishingGrantState: "active",
  };
}

describe("Instagram account media", () => {
  it("returns fresh safe media only to the connection-owning API key", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "instagram",
      handle: "@samplecircus",
      credentials: publishingCredentials(),
    });
    const otherProviderConnection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "pinterest",
      handle: "@not-instagram",
      credentials: { accessToken: "pin-secret" },
    });
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(init?.headers).toEqual({
          Authorization: "Bearer ig-secret-access-token",
        });
        const url = new URL(String(input));
        expect(url.origin).toBe("https://graph.instagram.com");
        expect(url.searchParams.get("fields")).toContain("children{");
        if (url.pathname.endsWith("/17841400000000000/media")) {
          expect(url.searchParams.get("limit")).toBe("3");
          return Response.json({
            data: [
              {
                id: "18000000000000001",
                caption: "Stilt walkers bringing the sunshine",
                media_type: "CAROUSEL_ALBUM",
                media_url: "https://scontent.cdninstagram.com/cover.jpg",
                permalink: "https://www.instagram.com/p/ABC123/",
                timestamp: "2026-08-12T18:00:00+0000",
                username: "samplecircus",
                alt_text: "Two colorful stilt walkers at an outdoor event",
                children: {
                  data: [
                    {
                      id: "18000000000000002",
                      media_type: "IMAGE",
                      media_url:
                        "https://scontent.cdninstagram.com/carousel-1.jpg",
                    },
                  ],
                },
              },
              { id: "ignored-unknown-type", media_type: "AUDIO" },
            ],
          });
        }
        if (url.pathname.endsWith("/18000000000000001")) {
          expect(url.searchParams.has("limit")).toBe(false);
          return Response.json({
            id: "18000000000000001",
            media_type: "CAROUSEL_ALBUM",
            media_url: "https://scontent.cdninstagram.com/cover-fresh.jpg",
            permalink: "https://www.instagram.com/p/ABC123/",
            username: "samplecircus",
          });
        }
        throw new Error(`Unexpected Instagram request: ${url}`);
      },
    );
    const instagram = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-app-secret",
      redirectUri: "https://socialfanout.com/v1/oauth/callback",
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [instagram] });
    const app = createApp({
      apiKeys: ["website-key", "other-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const listResponse = await request(app)
      .get(`/v1/connections/${connection.id}/media?limit=3`)
      .set("x-api-key", "website-key")
      .expect(200);

    expect(listResponse.body).toEqual({
      ok: true,
      media: [
        {
          id: "18000000000000001",
          mediaType: "CAROUSEL_ALBUM",
          mediaUrl: "https://scontent.cdninstagram.com/cover.jpg",
          caption: "Stilt walkers bringing the sunshine",
          permalink: "https://www.instagram.com/p/ABC123/",
          timestamp: "2026-08-12T18:00:00+0000",
          username: "samplecircus",
          altText: "Two colorful stilt walkers at an outdoor event",
          children: [
            {
              id: "18000000000000002",
              mediaType: "IMAGE",
              mediaUrl: "https://scontent.cdninstagram.com/carousel-1.jpg",
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(listResponse.body)).not.toContain(
      "ig-secret-access-token",
    );
    expect(listResponse.headers["cache-control"]).toBe("no-store, max-age=0");

    const itemResponse = await request(app)
      .get(
        `/v1/connections/${connection.id}/media/18000000000000001`,
      )
      .set("x-api-key", "website-key")
      .expect(200);
    expect(itemResponse.body.media.mediaUrl).toBe(
      "https://scontent.cdninstagram.com/cover-fresh.jpg",
    );

    await request(app)
      .get(`/v1/connections/${connection.id}/media`)
      .set("x-api-key", "other-key")
      .expect(404);
    await request(app)
      .get(`/v1/connections/${connection.id}/media?limit=100`)
      .set("x-api-key", "website-key")
      .expect(400);
    await request(app)
      .get(`/v1/connections/${connection.id}/media/not-a-media-id`)
      .set("x-api-key", "website-key")
      .expect(400);
    await request(app)
      .get(`/v1/connections/${otherProviderConnection.id}/media`)
      .set("x-api-key", "website-key")
      .expect(400);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("returns a sanitized provider failure without leaking Meta's response", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "instagram",
      handle: "@samplemagician",
      credentials: publishingCredentials(),
    });
    const instagram = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-app-secret",
      redirectUri: "https://socialfanout.com/v1/oauth/callback",
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: (async () =>
        Response.json(
          { error: { message: "provider detail that must stay private" } },
          { status: 500 },
        )) as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [instagram] });
    const app = createApp({
      apiKeys: ["website-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const response = await request(app)
      .get(`/v1/connections/${connection.id}/media`)
      .set("x-api-key", "website-key")
      .expect(502);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "provider_media_unavailable",
        message: "Instagram media is temporarily unavailable.",
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("provider detail");
    expect(response.headers["cache-control"]).toBe("no-store, max-age=0");
  });

  it("retries without optional alt_text when Instagram rejects that field", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "instagram",
      handle: "@samplemagician",
      credentials: publishingCredentials(),
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const fields = url.searchParams.get("fields") ?? "";
      if (fields.split(",").includes("alt_text")) {
        return Response.json(
          { error: { message: "Tried accessing nonexisting field alt_text" } },
          { status: 400 },
        );
      }
      expect(fields.split(",")).toContain("caption");
      return Response.json({
        data: [
          {
            id: "18000000000000003",
            media_type: "IMAGE",
            media_url: "https://scontent.cdninstagram.com/magic.jpg",
          },
        ],
      });
    });
    const instagram = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-app-secret",
      redirectUri: "https://socialfanout.com/v1/oauth/callback",
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [instagram] });
    const app = createApp({
      apiKeys: ["website-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const response = await request(app)
      .get(`/v1/connections/${connection.id}/media?limit=1`)
      .set("x-api-key", "website-key")
      .expect(200);

    expect(response.body.media).toEqual([
      {
        id: "18000000000000003",
        mediaType: "IMAGE",
        mediaUrl: "https://scontent.cdninstagram.com/magic.jpg",
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries without optional caption when the Instagram Login lane rejects it", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "instagram",
      handle: "@samplefanclub",
      credentials: publishingCredentials(),
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const fields = url.searchParams.get("fields") ?? "";
      if (fields.split(",").includes("caption")) {
        return Response.json(
          {
            error: {
              message:
                "Tried accessing nonexisting field (caption) on node type (Media)",
            },
          },
          { status: 400 },
        );
      }
      expect(fields.split(",")).toContain("alt_text");
      return Response.json({
        data: [
          {
            id: "18000000000000004",
            media_type: "IMAGE",
            media_url: "https://scontent.cdninstagram.com/game-show.jpg",
            alt_text: "Contestants standing behind game-show podiums",
          },
        ],
      });
    });
    const instagram = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-app-secret",
      redirectUri: "https://socialfanout.com/v1/oauth/callback",
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [instagram] });
    const app = createApp({
      apiKeys: ["website-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const response = await request(app)
      .get(`/v1/connections/${connection.id}/media?limit=1`)
      .set("x-api-key", "website-key")
      .expect(200);

    expect(response.body.media).toEqual([
      {
        id: "18000000000000004",
        mediaType: "IMAGE",
        mediaUrl: "https://scontent.cdninstagram.com/game-show.jpg",
        altText: "Contestants standing behind game-show podiums",
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry a genuine Instagram 400 unrelated to optional media fields", async () => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "instagram",
      handle: "@samplemagician",
      credentials: publishingCredentials(),
    });
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          error: {
            message:
              "Invalid OAuth access token while querying fields id,caption",
          },
        },
        { status: 400 },
      ),
    );
    const instagram = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-app-secret",
      redirectUri: "https://socialfanout.com/v1/oauth/callback",
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [instagram] });
    const app = createApp({
      apiKeys: ["website-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    await request(app)
      .get(`/v1/connections/${connection.id}/media`)
      .set("x-api-key", "website-key")
      .expect(502);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    { route: "media", expiresAt: 0 },
    { route: "media/18000000000000001", expiresAt: 0 },
    { route: "media", expiresAt: undefined },
    { route: "media/18000000000000001", expiresAt: undefined },
  ])("refreshes a verified token before reading $route with expiry $expiresAt", async ({ route, expiresAt }) => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "instagram",
      handle: "@samplecircus",
      credentials: {
        ...publishingCredentials(),
        expiresAt,
        // Legacy publishing receipts have no server stamp or grant state.
        ...(expiresAt === undefined
          ? {
              publishingGrantedViaOAuth: undefined,
              publishingGrantState: undefined,
            }
          : {}),
      },
    });
    const media = {
      id: "18000000000000001",
      media_type: "IMAGE",
      media_url: "https://scontent.cdninstagram.com/fresh.jpg",
    };
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://graph.instagram.com");
      if (url.pathname === "/refresh_access_token") {
        expect(url.searchParams.get("grant_type")).toBe("ig_refresh_token");
        expect(url.searchParams.get("access_token")).toBe(
          "ig-secret-access-token",
        );
        return Response.json({
          access_token: "ig-refreshed-token",
          expires_in: 5_184_000,
        });
      }
      expect(init?.headers).toEqual({
        Authorization: "Bearer ig-refreshed-token",
      });
      const persisted = await store.getCredentials(connection.id);
      expect(persisted).toMatchObject({
        accessToken: "ig-refreshed-token",
        publishingGrantedViaOAuth: true,
        publishingGrantState: "active",
        useCase: "publishing",
        scopes: [...INSTAGRAM_OAUTH_SCOPES],
      });
      expect(persisted?.expiresAt).toBeGreaterThan(Date.now());
      return Response.json(route === "media" ? { data: [media] } : media);
    });
    const instagram = createInstagramProvider({
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [instagram] });
    const app = createApp({
      apiKeys: ["website-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const response = await request(app)
      .get(`/v1/connections/${connection.id}/${route}`)
      .set("x-api-key", "website-key")
      .expect(200);

    const expectedMedia = {
      id: media.id,
      mediaType: "IMAGE",
      mediaUrl: media.media_url,
    };
    expect(response.body.media).toEqual(
      route === "media" ? [expectedMedia] : expectedMedia,
    );
    expect(JSON.stringify(response.body)).not.toContain("ig-refreshed-token");
    expect(response.headers["cache-control"]).toBe("no-store, max-age=0");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([0, undefined])("marks a verified token with expiry %s reconnect_required when refresh fails", async (expiresAt) => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "instagram",
      handle: "@samplecircus",
      credentials: { ...publishingCredentials(), expiresAt },
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      expect(new URL(String(input)).pathname).toBe("/refresh_access_token");
      return Response.json(
        { error: { message: "private refresh rejection" } },
        { status: 401 },
      );
    });
    const instagram = createInstagramProvider({
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [instagram] });
    const app = createApp({
      apiKeys: ["website-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const response = await request(app)
      .get(`/v1/connections/${connection.id}/media`)
      .set("x-api-key", "website-key")
      .expect(502);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "provider_media_unavailable",
        message: "Instagram media is temporarily unavailable.",
      },
    });
    expect(await store.getCredentials(connection.id)).toMatchObject({
      accessToken: "ig-secret-access-token",
      publishingGrantState: "reconnect_required",
    });
    // A reconnect-required row must not retry refresh or read media.
    await request(app)
      .get(`/v1/connections/${connection.id}/media/18000000000000001`)
      .set("x-api-key", "website-key")
      .expect(502);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "unverified legacy",
      patch: { publishingGrantedViaOAuth: undefined, useCase: undefined },
    },
    {
      label: "explicitly unverified",
      patch: { publishingGrantedViaOAuth: false },
    },
    {
      label: "missing publishing scope",
      patch: { scopes: ["instagram_business_basic"] },
    },
    {
      label: "reconnect-required",
      patch: { publishingGrantState: "reconnect_required" },
    },
  ])("refuses media reads for a $label publishing row", async ({ patch }) => {
    const store = createMemoryConnectionsStore();
    const connection = await store.create({
      apiKeyId: fingerprintApiKey("website-key"),
      provider: "instagram",
      handle: "@samplemagician",
      credentials: {
        ...publishingCredentials(),
        expiresAt: 0,
        ...patch,
      },
    });
    const fetchImpl = vi.fn();
    const instagram = createInstagramProvider({
      appId: "ig-app",
      appSecret: "ig-app-secret",
      redirectUri: "https://socialfanout.com/v1/oauth/callback",
      connectionsStore: store,
      resolveCredentials: (id) => store.getCredentials(id),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const registry = createProviderRegistry({ providers: [instagram] });
    const app = createApp({
      apiKeys: ["website-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const response = await request(app)
      .get(`/v1/connections/${connection.id}/media`)
      .set("x-api-key", "website-key")
      .expect(502);
    expect(response.body.error.code).toBe("provider_media_unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
