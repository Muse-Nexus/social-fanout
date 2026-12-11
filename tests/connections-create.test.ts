import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  createBlueskyProvider,
  createFacebookCommentsProvider,
  createFacebookMessagesProvider,
  createInstagramCommentsProvider,
  createInstagramProvider,
  createMetaProvider,
  createProviderRegistry,
  createRegistryAdapter,
} from "../src/providers/index.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";

function buildApp() {
  // Bluesky provider with format-only validation (no live verifier) so the
  // test stays keyless.
  const registry = createProviderRegistry({
    providers: [
      createBlueskyProvider(),
      createInstagramProvider(),
      createInstagramCommentsProvider(),
      createFacebookCommentsProvider(),
      createFacebookMessagesProvider(),
      createMetaProvider(),
    ],
  });
  const store = createMemoryConnectionsStore();
  const app = createApp({
    apiKeys: ["test-key"],
    adapter: createRegistryAdapter(registry),
    providerRegistry: registry,
    connectionsStore: store,
  });
  return { app };
}

// Persistence is verified through GET /v1/connections (not the raw store), so
// the assertion uses the same API-key fingerprint resolution as the writer.
async function listConnections(app: ReturnType<typeof buildApp>["app"]) {
  const res = await request(app)
    .get("/v1/connections")
    .set("Authorization", "Bearer test-key")
    .expect(200);
  return res.body.connections as Array<{ provider: string }>;
}

describe("POST /v1/connections — connect-time validation", () => {
  it("rejects forged Instagram app and Meta credentials because those providers are OAuth-only", async () => {
    const { app } = buildApp();
    const forgedPublishing = await request(app)
      .post("/v1/connections")
      .set("Authorization", "Bearer test-key")
      .send({
        provider: "instagram",
        handle: "victim publisher",
        credentials: {
          accessToken: "forged-publishing-token",
          userId: "forged-publishing-app-user",
          instagramUserId: "victim-professional-account",
        },
      })
      .expect(400);
    expect(forgedPublishing.body.error.code).toBe("provider_oauth_required");

    const forgedComments = await request(app)
      .post("/v1/connections")
      .set("Authorization", "Bearer test-key")
      .send({
        provider: "instagram_comments",
        handle: "victim · Comments",
        credentials: {
          accessToken: "forged-token",
          commentsAccessToken: "forged-token",
          userId: "forged-app-user",
          appScopedUserId: "forged-app-user",
          instagramUserId: "victim-professional-account",
          commentsScopes: [
            "instagram_business_basic",
            "instagram_business_manage_comments",
          ],
          commentsGrantedViaOAuth: true,
        },
      })
      .expect(400);
    expect(forgedComments.body.error.code).toBe("provider_oauth_required");

    for (const provider of ["facebook_comments", "facebook_messages"]) {
      const forgedFacebook = await request(app)
        .post("/v1/connections")
        .set("Authorization", "Bearer test-key")
        .send({
          provider,
          handle: "victim page",
          credentials: {
            userAccessToken: "forged-user-token",
            pages: [
              {
                id: "victim-page",
                name: "Victim",
                accessToken: "forged-page-token",
              },
            ],
          },
        })
        .expect(400);
      expect(forgedFacebook.body.error.code).toBe(
        "provider_oauth_required",
      );
    }

    const forgedMeta = await request(app)
      .post("/v1/connections")
      .set("Authorization", "Bearer test-key")
      .send({
        provider: "meta",
        handle: "victim page",
        credentials: {
          userAccessToken: "forged-token",
          pages: [],
        },
      })
      .expect(400);
    expect(forgedMeta.body.error.code).toBe("provider_oauth_required");
    expect(await listConnections(app)).toEqual([]);
  });

  it("rejects a Bluesky connection that uses a plain account password", async () => {
    const { app } = buildApp();
    const response = await request(app)
      .post("/v1/connections")
      .set("Authorization", "Bearer test-key")
      .send({
        provider: "bluesky",
        handle: "reviewer@example.com",
        credentials: {
          identifier: "reviewer@example.com",
          password: "Sup3rSecret!23",
        },
      })
      .expect(400);

    expect(response.body.ok).toBe(false);
    expect(response.body.error.code).toBe("invalid_app_password");
    // Nothing should be persisted when validation fails.
    expect(await listConnections(app)).toHaveLength(0);
  });

  it("accepts a Bluesky connection with a correctly formatted app password", async () => {
    const { app } = buildApp();
    const response = await request(app)
      .post("/v1/connections")
      .set("Authorization", "Bearer test-key")
      .send({
        provider: "bluesky",
        handle: "musenexus.bsky.social",
        credentials: {
          identifier: "musenexus.bsky.social",
          appPassword: "abcd-efgh-ijkl-mnop",
        },
      })
      .expect(201);

    expect(response.body.ok).toBe(true);
    expect(response.body.connection.provider).toBe("bluesky");
    expect(await listConnections(app)).toHaveLength(1);
  });
});
