import { describe, expect, it, vi } from "vitest";
import { createMemoryConnectionsStore } from "../../src/lib/connections-store.js";
import {
  createMemoryInstagramMessagesOperationStore,
} from "../../src/lib/instagram-messages-operation-store.js";
import {
  createInstagramMessagesProvider,
  fetchInstagramMessageSenderProfile,
  hasActiveInstagramMessagesGrant,
  INSTAGRAM_MESSAGES_OAUTH_SCOPES,
  MAX_INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS,
  parseInstagramMessagesConnectionCredentials,
  subscribeInstagramAccountToMessages,
} from "../../src/providers/instagram-messages.js";

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function oauthFetch(
  options: {
    permissions?: readonly string[] | "omit";
    subscriptionStatus?: number;
  } = {},
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === "https://api.instagram.com/oauth/access_token") {
      return json({
        access_token: "messages-short",
        user_id: "messages-app-user",
        ...(options.permissions === "omit"
          ? {}
          : {
              permissions:
                options.permissions ?? INSTAGRAM_MESSAGES_OAUTH_SCOPES,
            }),
      });
    }
    if (url.startsWith("https://graph.instagram.com/access_token")) {
      return json({
        access_token: "messages-long",
        expires_in: 5_184_000,
        token_type: "bearer",
      });
    }
    if (url.includes("/me?")) {
      return json({
        id: "messages-app-user",
        user_id: "ig-professional-42",
        username: "muse.messages",
      });
    }
    if (url.includes("/subscribed_apps")) {
      const status = options.subscriptionStatus ?? 200;
      return status === 200
        ? json({ success: true })
        : json({ error: { message: "subscription rejected" } }, status);
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

describe("standalone Instagram Messages provider", () => {
  function activeCredentials(token = "working-messages-token") {
    return {
      userId: "messages-app-user",
      appScopedUserId: "messages-app-user",
      instagramUserId: "ig-professional-42",
      messagesAccessToken: token,
      messagesExpiresAt: Date.now() + 60_000,
      messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES],
      messagesGrantedViaOAuth: true,
      messagesGrantState: "active" as const,
      useCase: "messages" as const,
    };
  }

  it("requires dedicated Messages use-case provenance for an active grant", () => {
    const credentials = activeCredentials();
    expect(
      hasActiveInstagramMessagesGrant(
        parseInstagramMessagesConnectionCredentials(credentials),
      ),
    ).toBe(true);
    expect(
      hasActiveInstagramMessagesGrant(
        parseInstagramMessagesConnectionCredentials({
          ...credentials,
          useCase: "comments",
        }),
      ),
    ).toBe(false);
    expect(
      hasActiveInstagramMessagesGrant(
        parseInstagramMessagesConnectionCredentials({
          ...credentials,
          useCase: undefined,
        }),
      ),
    ).toBe(false);
  });

  it("starts only the explicit messages lane with the exact two scopes", async () => {
    const provider = createInstagramMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri:
        "https://socialfanout.com/v1/connections/instagram_messages/callback",
    });

    const started = await provider.startOAuth({
      apiKeyFingerprint: "owner",
      useCase: "messages",
    });
    const url = new URL(started.authorizationUrl);
    expect(url.hostname).toBe("www.instagram.com");
    expect(url.searchParams.get("scope")?.split(",")).toEqual([
      ...INSTAGRAM_MESSAGES_OAUTH_SCOPES,
    ]);
    expect(url.searchParams.get("enable_fb_login")).toBe("false");
    expect(url.searchParams.has("force_reauth")).toBe(false);
    expect(provider.descriptor).toMatchObject({
      id: "instagram_messages",
      configured: true,
      capabilities: { platforms: [] },
    });
    await expect(
      provider.publishPost({
        platform: "instagram",
        accountId: "x",
        text: "not allowed",
      }),
    ).rejects.toThrow(/cannot publish posts/i);
  });

  it("persists a pending reservation before activating the messages subscription", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl, calls } = oauthFetch();
    const provider = createInstagramMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri: "https://example.test/messages/callback",
      connectionsStore,
      operationStore: createMemoryInstagramMessagesOperationStore({
        connectionsStore,
      }),
      fetchImpl,
    });

    const result = await provider.handleOAuthCallback({
      code: "code",
      state: "state",
      apiKeyFingerprint: "owner",
      useCase: "messages",
    });

    expect(result.provider).toBe("instagram_messages");
    const rows = await connectionsStore.list("owner");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.provider).toBe("instagram_messages");
    const credentials = await connectionsStore.getCredentials(rows[0]!.id);
    expect(credentials).toMatchObject({
      userId: "messages-app-user",
      instagramUserId: "ig-professional-42",
      messagesAccessToken: "messages-long",
      messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES],
      messagesGrantedViaOAuth: true,
      messagesGrantState: "active",
      messagesExpiresAt: expect.any(Number),
      useCase: "messages",
    });
    expect(credentials).not.toHaveProperty("accessToken");
    expect(credentials).not.toHaveProperty("commentsAccessToken");
    const subscription = calls.find((call) =>
      call.url.includes("/ig-professional-42/subscribed_apps"),
    );
    expect(subscription).toBeTruthy();
    expect(
      new URL(subscription!.url).searchParams.get("subscribed_fields"),
    ).toBe("messages");
    expect(subscription!.init).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer messages-long" },
    });
    expect(subscription!.url).not.toContain("messages-long");
  });

  it("keeps a reconnect reservation after a definitive subscription rejection", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const { fetchImpl } = oauthFetch({ subscriptionStatus: 403 });
    const provider = createInstagramMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri: "https://example.test/messages/callback",
      connectionsStore,
      operationStore: createMemoryInstagramMessagesOperationStore({
        connectionsStore,
      }),
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "messages",
      }),
    ).rejects.toThrow(/subscription failed \(403\)/i);
    const rows = await connectionsStore.list("owner");
    expect(rows).toHaveLength(1);
    expect(await connectionsStore.getCredentials(rows[0]!.id)).toMatchObject({
      messagesGrantedViaOAuth: false,
      messagesGrantState: "reconnect_required",
    });
  });

  it("lets a second API key connect the same account's Messages with its own grant", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "other-owner",
      provider: "instagram_messages",
      handle: "messages",
      credentials: activeCredentials("other-owner-secret"),
    });
    const { fetchImpl, calls } = oauthFetch();
    const provider = createInstagramMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri: "https://example.test/messages/callback",
      connectionsStore,
      operationStore: createMemoryInstagramMessagesOperationStore({
        connectionsStore,
      }),
      fetchImpl,
    });

    await provider.handleOAuthCallback({
      code: "code",
      state: "state",
      apiKeyFingerprint: "new-owner",
      useCase: "messages",
    });
    const [added] = await connectionsStore.list("new-owner");
    expect(added?.provider).toBe("instagram_messages");
    expect(calls.some((call) => call.url.includes("/subscribed_apps"))).toBe(true);
    // The other key keeps its own grant and token.
    const [kept] = await connectionsStore.list("other-owner");
    expect(await connectionsStore.getCredentials(kept!.id)).toMatchObject({
      messagesAccessToken: "other-owner-secret",
    });
  });

  it("locks an ambiguous reauthorization and retains both dedicated tokens", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const existing = await connectionsStore.create({
      apiKeyId: "owner",
      provider: "instagram_messages",
      handle: "messages",
      credentials: activeCredentials(),
    });
    const { fetchImpl } = oauthFetch({ subscriptionStatus: 503 });
    const provider = createInstagramMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri: "https://example.test/messages/callback",
      connectionsStore,
      operationStore: createMemoryInstagramMessagesOperationStore({
        connectionsStore,
      }),
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "messages",
      }),
    ).rejects.toThrow(/outcome is unknown/i);
    expect(await connectionsStore.getCredentials(existing.id)).toMatchObject({
      messagesAccessToken: "messages-long",
      messagesPreviousAccessToken: "working-messages-token",
      messagesGrantedViaOAuth: false,
      messagesGrantState: "reconnect_required",
    });
  });

  it("does not POST a subscription when deletion owns the connection fence first", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const existing = await connectionsStore.create({
      apiKeyId: "owner",
      provider: "instagram_messages",
      handle: "messages",
      credentials: activeCredentials(),
    });
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    const deletion = await operationStore.claim({
      connectionId: existing.id,
      operation: "deletion",
      expectedApiKeyFingerprint: "owner",
    });
    expect(deletion.kind).toBe("claimed");
    const { fetchImpl, calls } = oauthFetch();
    const provider = createInstagramMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri: "https://example.test/messages/callback",
      connectionsStore,
      operationStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "messages",
      }),
    ).rejects.toThrow(/activation or deletion is already in progress/i);

    expect(
      calls.filter(
        (call) =>
          call.url.includes("/subscribed_apps") && call.init?.method === "POST",
      ),
    ).toEqual([]);
    expect(await connectionsStore.getCredentials(existing.id)).toMatchObject({
      messagesAccessToken: "working-messages-token",
      messagesGrantState: "active",
    });
  });

  it("does not POST a subscription after a renewal response loses freshness", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const operationStore = createMemoryInstagramMessagesOperationStore({
      connectionsStore,
    });
    vi.spyOn(operationStore, "renew").mockRejectedValueOnce(
      new Error("operation response exceeded its freshness deadline"),
    );
    const { fetchImpl, calls } = oauthFetch();
    const provider = createInstagramMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri: "https://example.test/messages/callback",
      connectionsStore,
      operationStore,
      fetchImpl,
    });

    await expect(
      provider.handleOAuthCallback({
        code: "code",
        state: "state",
        apiKeyFingerprint: "owner",
        useCase: "messages",
      }),
    ).rejects.toThrow(/lost its durable safety fence/i);
    expect(
      calls.filter((call) => call.url.includes("/subscribed_apps")),
    ).toEqual([]);
  });

  it("caps the provider timeout well below the durable fence lease", async () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    await expect(
      subscribeInstagramAccountToMessages({
        accessToken: "dedicated-messages-token",
        instagramUserId: "ig-professional-42",
        timeoutMs: Number.MAX_SAFE_INTEGER,
        fetchImpl: (async () =>
          Response.json({ success: true })) as typeof fetch,
      }),
    ).resolves.toMatchObject({ status: "confirmed" });
    expect(timeoutSpy).toHaveBeenCalledWith(
      expect.any(Function),
      MAX_INSTAGRAM_MESSAGES_PROVIDER_TIMEOUT_MS,
    );
    timeoutSpy.mockRestore();
  });

  it("fails closed when the provider receipt is missing or broader than the lane", async () => {
    for (const permissions of [
      "omit" as const,
      [
        ...INSTAGRAM_MESSAGES_OAUTH_SCOPES,
        "instagram_business_manage_comments",
      ] as const,
    ]) {
      const connectionsStore = createMemoryConnectionsStore();
      const { fetchImpl, calls } = oauthFetch({ permissions });
      const provider = createInstagramMessagesProvider({
        appId: "messages-app",
        appSecret: "messages-secret",
        redirectUri: "https://example.test/messages/callback",
        connectionsStore,
        operationStore: createMemoryInstagramMessagesOperationStore({
          connectionsStore,
        }),
        fetchImpl,
      });
      await expect(
        provider.handleOAuthCallback({
          code: "code",
          state: "state",
          apiKeyFingerprint: "owner",
          useCase: "messages",
        }),
      ).rejects.toThrow(
        /granted-permissions|outside this least-privilege lane/i,
      );
      expect(await connectionsStore.list("owner")).toEqual([]);
      expect(calls.some((call) => call.url.includes("/subscribed_apps"))).toBe(
        false,
      );
    }
  });

  it("requires the explicit messages use case and never accepts another lane", async () => {
    const provider = createInstagramMessagesProvider({
      appId: "messages-app",
      appSecret: "messages-secret",
      redirectUri: "https://example.test/messages/callback",
    });
    await expect(
      provider.startOAuth({ apiKeyFingerprint: "owner" }),
    ).rejects.toThrow(/explicit messages OAuth use case/i);
    await expect(
      provider.startOAuth({
        apiKeyFingerprint: "owner",
        useCase: "comments",
      }),
    ).rejects.toThrow(/unsupported/i);
  });
});

describe("Instagram Messages sender profile lookup", () => {
  it("uses the dedicated bearer token and normalizes username as a handle", async () => {
    const fetchImpl = vi.fn(async () =>
      json({ name: "Grace Hopper", username: "grace_h" }),
    ) as unknown as typeof fetch;
    await expect(
      fetchInstagramMessageSenderProfile({
        accessToken: "dedicated-messages-token",
        senderId: "ig-scoped-customer",
        fetchImpl,
      }),
    ).resolves.toEqual({ status: "resolved", authorName: "@grace_h" });

    const [url, init] = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(url)).toBe(
      "https://graph.instagram.com/v25.0/ig-scoped-customer?fields=name%2Cusername",
    );
    expect(String(url)).not.toContain("dedicated-messages-token");
    expect(init).toMatchObject({
      method: "GET",
      headers: { Authorization: "Bearer dedicated-messages-token" },
    });
  });

  it("falls back to the profile name, then honestly reports no display name", async () => {
    await expect(
      fetchInstagramMessageSenderProfile({
        accessToken: "messages-token",
        senderId: "sender",
        fetchImpl: (async () =>
          json({ name: "  Grace   Hopper  " })) as typeof fetch,
      }),
    ).resolves.toEqual({ status: "resolved", authorName: "Grace Hopper" });
    await expect(
      fetchInstagramMessageSenderProfile({
        accessToken: "messages-token",
        senderId: "sender",
        fetchImpl: (async () => json({ name: "", username: "" })) as typeof fetch,
      }),
    ).resolves.toEqual({
      status: "unavailable",
      reason: "profile_has_no_display_name",
    });
  });

  it("fails safely on provider rejection and timeout", async () => {
    await expect(
      fetchInstagramMessageSenderProfile({
        accessToken: "messages-token",
        senderId: "sender",
        fetchImpl: (async () => json({ error: {} }, 500)) as typeof fetch,
      }),
    ).resolves.toEqual({ status: "unavailable", reason: "provider_rejected" });

    const timeoutFetch = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    ) as unknown as typeof fetch;
    await expect(
      fetchInstagramMessageSenderProfile({
        accessToken: "messages-token",
        senderId: "sender",
        fetchImpl: timeoutFetch,
        timeoutMs: 5,
      }),
    ).resolves.toEqual({
      status: "unavailable",
      reason: "provider_unavailable",
    });
  });
});
