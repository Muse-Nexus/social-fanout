import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
} from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { INSTAGRAM_COMMENTS_OAUTH_SCOPES } from "../src/providers/instagram.js";
import { createTestAdapter } from "./helpers.js";

describe("Instagram comments dashboard capability", () => {
  it("derives Comments: Enabled from protected credentials, never editable brand metadata", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const owner = fingerprintApiKey("test-key");
    const spoofed = await connectionsStore.create({
      apiKeyId: owner,
      provider: "instagram",
      handle: "spoofed",
      brandMetadata: { instagramCommentsEnabled: true },
      credentials: {
        accessToken: "publish-token",
        userId: "app-user-spoofed",
        appScopedUserId: "app-user-spoofed",
        instagramUserId: "professional-spoofed",
        scopes: [
          "instagram_business_basic",
          "instagram_business_content_publish",
        ],
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        useCase: "publishing",
      },
    });
    const enabled = await connectionsStore.create({
      apiKeyId: owner,
      provider: "instagram_comments",
      handle: "enabled",
      brandMetadata: { instagramCommentsEnabled: false },
      credentials: {
        accessToken: "protected-comments-token",
        commentsAccessToken: "protected-comments-token",
        userId: "app-user-enabled",
        appScopedUserId: "app-user-enabled",
        instagramUserId: "professional-enabled",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        useCase: "comments",
      },
    });
    const publishingExpired = await connectionsStore.create({
      apiKeyId: owner,
      provider: "instagram",
      handle: "publishing-expired",
      credentials: {
        accessToken: "expired-publishing-token",
        userId: "publishing-app-user",
        appScopedUserId: "publishing-app-user",
        instagramUserId: "publishing-professional-user",
        scopes: [
          "instagram_business_basic",
          "instagram_business_content_publish",
        ],
        expiresAt: Date.now() - 1,
        useCase: "publishing",
        publishingGrantedViaOAuth: true,
        publishingGrantState: "active",
      },
    });
    const expired = await connectionsStore.create({
      apiKeyId: owner,
      provider: "instagram_comments",
      handle: "expired",
      credentials: {
        accessToken: "expired-protected-comments-token",
        commentsAccessToken: "expired-protected-comments-token",
        userId: "app-user-expired",
        appScopedUserId: "app-user-expired",
        instagramUserId: "professional-expired",
        scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
        commentsGrantedViaOAuth: true,
        commentsGrantState: "active",
        commentsExpiresAt: Date.now() - 1,
        useCase: "comments",
      },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
    });

    const response = await request(app)
      .get("/dashboard/api/connections")
      .set("x-api-key", "test-key")
      .expect(200);
    const fakeAccount = response.body.accounts.find(
      (account: { id: string }) => account.id === spoofed.id,
    );
    const enabledAccount = response.body.accounts.find(
      (account: { id: string }) => account.id === enabled.id,
    );
    const expiredAccount = response.body.accounts.find(
      (account: { id: string }) => account.id === expired.id,
    );
    const publishingExpiredAccount = response.body.accounts.find(
      (account: { id: string }) => account.id === publishingExpired.id,
    );

    expect(fakeAccount.capabilities).toEqual({
      comments: false,
      publish: true,
      pendingComments: false,
      reconnectRequired: false,
      publishReconnectRequired: false,
    });
    expect(fakeAccount.profile.details).not.toContainEqual({
      label: "Comments",
      value: "Enabled",
    });
    expect(enabledAccount.capabilities).toEqual({
      comments: true,
      publish: false,
      pendingComments: false,
      reconnectRequired: false,
      publishReconnectRequired: false,
    });
    expect(enabledAccount.profile.details).toContainEqual({
      label: "Comments",
      value: "Enabled",
    });
    expect(expiredAccount.capabilities).toEqual({
      comments: false,
      publish: false,
      pendingComments: false,
      reconnectRequired: true,
      publishReconnectRequired: false,
    });
    expect(expiredAccount.profile.details).toContainEqual({
      label: "Comments",
      value: "Reconnect required",
    });
    expect(publishingExpiredAccount.capabilities).toEqual({
      comments: false,
      publish: false,
      pendingComments: false,
      reconnectRequired: false,
      publishReconnectRequired: true,
    });
    expect(publishingExpiredAccount.profile.details).toContainEqual({
      label: "Publishing",
      value: "Reconnect required",
    });
    expect(JSON.stringify(response.body)).not.toContain(
      "protected-comments-token",
    );
    expect(JSON.stringify(response.body)).not.toContain(
      "expired-protected-comments-token",
    );
    expect(JSON.stringify(response.body)).not.toContain(
      "instagram_business_manage_comments",
    );
  });

  it("keeps the comments receipt on the selected API key while preserving aggregate listing", async () => {
    const originalFetch = globalThis.fetch;
    const userId = "comments-reviewer";
    const sessionToken = "eyJ-comments-reviewer-session";
    globalThis.fetch = (async (input, init) => {
      if (String(input).includes("/auth/v1/user")) {
        const authorization = new Headers(init?.headers).get("authorization");
        return authorization === `Bearer ${sessionToken}`
          ? new Response(JSON.stringify({ id: userId }), { status: 200 })
          : new Response("{}", { status: 401 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const apiKeyStore = createMemoryApiKeyStore();
      const keyA = await apiKeyStore.create("selected", userId);
      const keyB = await apiKeyStore.create("comments-enabled", userId);
      const connectionsStore = createMemoryConnectionsStore();
      const selectedConnection = await connectionsStore.create({
        apiKeyId: fingerprintApiKey(keyA.key),
        provider: "instagram_comments",
        handle: "selected-without-comments",
        credentials: {
          accessToken: "selected-publish-token",
          instagramUserId: "selected-instagram-id",
          scopes: [
            "instagram_business_basic",
            "instagram_business_content_publish",
          ],
          useCase: "publishing",
        },
      });
      const otherConnection = await connectionsStore.create({
        apiKeyId: fingerprintApiKey(keyB.key),
        provider: "instagram_comments",
        handle: "other-key-comments",
        credentials: {
          accessToken: "other-comments-token",
          commentsAccessToken: "other-comments-token",
          userId: "other-app-scoped-id",
          appScopedUserId: "other-app-scoped-id",
          instagramUserId: "other-instagram-id",
          scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
          commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
          commentsGrantedViaOAuth: true,
          commentsGrantState: "active",
          commentsExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
          useCase: "comments",
        },
      });
      const app = createApp({
        apiKeys: [],
        adapter: createTestAdapter(),
        apiKeyStore,
        connectionsStore,
        publicConfig: { supabaseUrl: "https://stub.supabase.co" },
        supabaseServiceRoleKey: "service-role",
      });
      const authHeaders = {
        authorization: `Bearer ${sessionToken}`,
        "x-api-key": `id:${keyA.id}`,
      };

      const aggregate = await request(app)
        .get("/dashboard/api/connections")
        .set(authHeaders)
        .expect(200);
      expect(aggregate.body.accounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: selectedConnection.id,
            capabilities: expect.objectContaining({ comments: false }),
          }),
          expect.objectContaining({
            id: otherConnection.id,
            capabilities: expect.objectContaining({ comments: true }),
          }),
        ]),
      );

      const selected = await request(app)
        .get("/dashboard/api/connections?scope=selected")
        .set(authHeaders)
        .expect(200);
      expect(selected.body.accounts).toEqual([
        expect.objectContaining({
          id: selectedConnection.id,
          capabilities: expect.objectContaining({ comments: false }),
        }),
      ]);
      expect(selected.body.accounts).not.toContainEqual(
        expect.objectContaining({ id: otherConnection.id }),
      );

      await request(app)
        .get("/dashboard/api/connections?scope=selected")
        .set("authorization", `Bearer ${sessionToken}`)
        .expect(401);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
