import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import {
  createMemoryEngagementStore,
  createInstagramMessagesTargetResolver,
  createInstagramEngagementTargetResolver,
  createMetaEngagementTargetResolver,
} from "../src/lib/engagement-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createSupabaseEngagementStore } from "../src/lib/supabase-engagement-store.js";

function baseInput(
  overrides: Partial<
    Parameters<ReturnType<typeof createMemoryEngagementStore>["ingest"]>[0]
  > = {},
) {
  return {
    provider: "meta",
    platform: "facebook",
    eventType: "comment" as const,
    externalId: "comment_1",
    parentExternalId: "post_1",
    pageId: "page_1",
    apiKeyFingerprint: "key_a",
    connectionId: "conn_a",
    authorId: "user_1",
    authorName: "Ada",
    text: "hello!",
    raw: { id: "comment_1" },
    ...overrides,
  };
}

describe("memory engagement store", () => {
  it("ingests a new event with status=new", async () => {
    const store = createMemoryEngagementStore();
    const event = await store.ingest(baseInput());
    expect(event).toBeDefined();
    expect(event?.status).toBe("new");
    expect(event?.externalId).toBe("comment_1");
  });

  it("dedupes on (provider, externalId) — second ingest returns undefined", async () => {
    const store = createMemoryEngagementStore();
    const first = await store.ingest(baseInput());
    const second = await store.ingest(
      baseInput({ text: "different text, same id" }),
    );
    expect(first).toBeDefined();
    expect(second).toBeUndefined();

    const listed = await store.list("key_a");
    expect(listed).toHaveLength(1);
    expect(listed[0].text).toBe("hello!"); // first write wins
  });

  it("allows the same externalId across different providers", async () => {
    const store = createMemoryEngagementStore();
    const meta = await store.ingest(baseInput({ provider: "meta" }));
    const other = await store.ingest(baseInput({ provider: "twitter" }));
    expect(meta).toBeDefined();
    expect(other).toBeDefined();
  });

  it("hard-deletes linked events and their in-memory dedupe references", async () => {
    const store = createMemoryEngagementStore();
    await store.ingest(baseInput({ connectionId: "conn_meta" }));
    await store.ingest(
      baseInput({
        connectionId: "conn_other",
        externalId: "comment_other",
      }),
    );
    await store.ingest(
      baseInput({
        connectionId: undefined,
        pageId: "ig_account_meta",
        externalId: "comment_unmatched_meta",
      }),
    );

    await expect(
      store.deleteByConnectionIds?.(["conn_meta"], ["ig_account_meta"]),
    ).resolves.toBe(2);
    expect(
      (await store.list("key_a")).map((event) => event.externalId),
    ).toEqual(["comment_other"]);
    await expect(
      store.ingest(baseInput({ connectionId: "conn_meta" })),
    ).resolves.toBeDefined();
  });

  it("list() scopes strictly to the requesting apiKeyFingerprint", async () => {
    const store = createMemoryEngagementStore();
    await store.ingest(
      baseInput({ externalId: "c1", apiKeyFingerprint: "key_a" }),
    );
    await store.ingest(
      baseInput({ externalId: "c2", apiKeyFingerprint: "key_b" }),
    );

    const forA = await store.list("key_a");
    const forB = await store.list("key_b");
    expect(forA.map((e) => e.externalId)).toEqual(["c1"]);
    expect(forB.map((e) => e.externalId)).toEqual(["c2"]);
  });

  it("list() filters by status and provider, newest first, respecting limit", async () => {
    const store = createMemoryEngagementStore();
    await store.ingest(
      baseInput({ externalId: "c1", receivedAt: "2026-01-01T00:00:00.000Z" }),
    );
    await store.ingest(
      baseInput({ externalId: "c2", receivedAt: "2026-01-02T00:00:00.000Z" }),
    );
    await store.ingest(
      baseInput({
        externalId: "c3",
        provider: "twitter",
        receivedAt: "2026-01-03T00:00:00.000Z",
      }),
    );

    const metaOnly = await store.list("key_a", { provider: "meta" });
    expect(metaOnly.map((e) => e.externalId)).toEqual(["c2", "c1"]);

    const limited = await store.list("key_a", { limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0].externalId).toBe("c3");
  });

  it("get() returns undefined when the event belongs to a different key", async () => {
    const store = createMemoryEngagementStore();
    const event = await store.ingest(baseInput({ apiKeyFingerprint: "key_a" }));
    const wrongKey = await store.get(event!.id, "key_b");
    const rightKey = await store.get(event!.id, "key_a");
    expect(wrongKey).toBeUndefined();
    expect(rightKey?.id).toBe(event!.id);
  });

  it("setStatus() updates status + repliedPostId and refuses cross-key access", async () => {
    const store = createMemoryEngagementStore();
    const event = await store.ingest(baseInput({ apiKeyFingerprint: "key_a" }));

    const wrongKeyUpdate = await store.setStatus(event!.id, "key_b", "replied");
    expect(wrongKeyUpdate).toBeUndefined();

    const updated = await store.setStatus(
      event!.id,
      "key_a",
      "replied",
      "reply_comment_99",
    );
    expect(updated?.status).toBe("replied");
    expect(updated?.repliedPostId).toBe("reply_comment_99");
  });

  it("clampInboxLimit defaults, caps, and floors invalid values", async () => {
    const { clampInboxLimit } = await import("../src/lib/engagement-store.js");
    expect(clampInboxLimit(undefined)).toBe(50);
    expect(clampInboxLimit(0)).toBe(50);
    expect(clampInboxLimit(-5)).toBe(50);
    expect(clampInboxLimit(NaN)).toBe(50);
    expect(clampInboxLimit(10)).toBe(10);
    expect(clampInboxLimit(9999)).toBe(200);
  });
});

describe("Supabase engagement privacy deletion", () => {
  it("propagates an ingest HTTP failure instead of misreporting it as a duplicate", async () => {
    const store = createSupabaseEngagementStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async () =>
        new Response('{"message":"sensitive database detail"}', {
          status: 503,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });

    await expect(store.ingest(baseInput())).rejects.toThrow(
      "Supabase POST engagement_events failed (503)",
    );
    await expect(store.ingest(baseInput())).rejects.not.toThrow(
      /sensitive database detail/,
    );
  });

  it("hard-deletes rows by connection id and Meta Page/IG account id", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const store = createSupabaseEngagementStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), method: String(init?.method) });
        const rows =
          calls.length === 1
            ? [{ id: "event_meta" }]
            : [{ id: "event_unmatched_meta" }];
        return new Response(JSON.stringify(rows), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    await expect(
      store.deleteByConnectionIds?.(
        ["conn_meta", "conn_threads"],
        ["page_meta", "ig_meta"],
      ),
    ).resolves.toBe(2);
    expect(calls.map((call) => call.method)).toEqual(["DELETE", "DELETE"]);
    expect(new URL(calls[0].url).searchParams.get("connection_id")).toBe(
      "in.(conn_meta,conn_threads)",
    );
    const accountDeleteUrl = new URL(calls[1].url);
    expect(accountDeleteUrl.searchParams.get("connection_id")).toBe("is.null");
    expect(accountDeleteUrl.searchParams.get("provider")).toBe("in.(meta)");
    expect(accountDeleteUrl.searchParams.get("page_id")).toBe(
      "in.(page_meta,ig_meta)",
    );
  });

  it("propagates protected list/get/status failures instead of degrading to empty or missing", async () => {
    const store = createSupabaseEngagementStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async () =>
        new Response("unavailable", { status: 503 })) as typeof fetch,
    });

    await expect(store.list("owner")).rejects.toThrow(
      "Supabase GET engagement_events failed (503)",
    );
    await expect(store.get("event", "owner")).rejects.toThrow(
      "Supabase GET engagement_events failed (503)",
    );
    await expect(
      store.setStatus("event", "owner", "dismissed"),
    ).rejects.toThrow("Supabase PATCH engagement_events failed (503)");
  });

  it("uses compare-and-set status filters for reply claim and completion", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const baseRow = {
      id: "event-1",
      connection_id: "connection-1",
      api_key_fingerprint: "owner",
      provider: "instagram",
      platform: "instagram",
      event_type: "comment",
      external_id: "comment-1",
      parent_external_id: "media-1",
      page_id: "ig-1",
      author_id: null,
      author_name: null,
      text: "hello",
      raw: {},
      received_at: "2026-07-15T00:00:00.000Z",
      status: "new",
      reply_claimed_at: null,
      replied_post_id: null,
      reply_provider_id_fingerprint: null,
      reply_text: null,
      replied_at: null,
      provider_hidden: null,
      visibility_updated_at: null,
      reply_deleted_at: null,
    };
    const store = createSupabaseEngagementStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        calls.push({ url: String(url), body });
        return Response.json([{ ...baseRow, ...body }]);
      }) as typeof fetch,
    });

    await expect(store.claimReply("event-1", "owner")).resolves.toMatchObject({
      status: "replying",
      replyClaimedAt: expect.any(String),
    });
    await expect(
      store.completeReply("event-1", "owner", "reply-1"),
    ).resolves.toMatchObject({
      status: "replied",
      repliedPostId: "reply-1",
      repliedAt: expect.any(String),
    });
    expect(new URL(calls[0].url).searchParams.get("status")).toBe("eq.new");
    expect(new URL(calls[1].url).searchParams.get("status")).toBe(
      "eq.replying",
    );
  });

  it("reads, writes, and probes provider-authored occurrence time", async () => {
    const calls: Array<{
      url: string;
      method: string;
      body?: Array<Record<string, unknown>>;
    }> = [];
    const providerOccurredAt = "2026-07-15T08:00:00.000Z";
    const store = createSupabaseEngagementStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Array<Record<string, unknown>>)
          : undefined;
        calls.push({
          url: String(url),
          method: String(init?.method),
          ...(body ? { body } : {}),
        });
        if (init?.method === "GET") return Response.json([]);
        return Response.json([
          {
            id: "message-event-1",
            connection_id: "messages-connection",
            api_key_fingerprint: "owner",
            provider: "instagram_messages",
            platform: "instagram",
            event_type: "message",
            external_id: "message-mid-1",
            parent_external_id: null,
            page_id: "ig-professional",
            author_id: "ig-customer",
            author_name: null,
            text: "hello",
            raw: {},
            provider_occurred_at: providerOccurredAt,
            received_at: "2026-07-15T08:00:01.000Z",
            status: "new",
            reply_claimed_at: null,
            replied_post_id: null,
            reply_provider_id_fingerprint: null,
            reply_text: null,
            replied_at: null,
            provider_hidden: null,
            visibility_updated_at: null,
            reply_deleted_at: null,
          },
        ]);
      }) as typeof fetch,
    });

    await expect(store.checkReadiness?.()).resolves.toBeUndefined();
    await expect(
      store.ingest(
        baseInput({
          provider: "instagram_messages",
          eventType: "message",
          externalId: "message-mid-1",
          providerOccurredAt,
        }),
      ),
    ).resolves.toMatchObject({ providerOccurredAt });

    expect(new URL(calls[0]!.url).searchParams.get("select")).toContain(
      "provider_occurred_at",
    );
    expect(calls[1]!.body?.[0]).toMatchObject({
      provider_occurred_at: providerOccurredAt,
    });
  });

  it("keeps reply, visibility, and reply-deletion completion contracts separate", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const baseRow = {
      id: "event-1",
      connection_id: "connection-1",
      api_key_fingerprint: "owner",
      provider: "instagram_comments",
      platform: "instagram",
      event_type: "comment",
      external_id: "comment-1",
      parent_external_id: "media-1",
      page_id: "ig-1",
      author_id: null,
      author_name: null,
      text: "hello",
      raw: {},
      received_at: "2026-07-15T00:00:00.000Z",
      status: "replying",
      reply_claimed_at: "2026-07-15T00:00:00.000Z",
      replied_post_id: null,
      reply_provider_id_fingerprint: null,
      reply_text: null,
      replied_at: null,
      provider_hidden: null,
      visibility_updated_at: null,
      reply_deleted_at: null,
    };
    const store = createSupabaseEngagementStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        calls.push({ url: String(url), body });
        return Response.json([{ ...baseRow, ...body }]);
      }) as typeof fetch,
    });
    const receipt = "a".repeat(64);
    await store.completeReply(
      "event-1",
      "owner",
      "provider-reply",
      "stored reply text",
      receipt,
    );
    await store.setProviderVisibility("event-1", "owner", true);
    await store.completeReplyDeletion(
      "event-1",
      "owner",
      "provider-reply",
    );

    expect(calls[0]?.body).toMatchObject({
      status: "replied",
      replied_post_id: "provider-reply",
      reply_text: "stored reply text",
      reply_provider_id_fingerprint: receipt,
    });
    expect(calls[1]?.body).toMatchObject({ provider_hidden: true });
    expect(calls[1]?.body).not.toHaveProperty("status");
    const deleteUrl = new URL(calls[2]!.url);
    expect(deleteUrl.searchParams.get("status")).toBe("eq.replied");
    expect(deleteUrl.searchParams.get("replied_post_id")).toBe(
      "eq.provider-reply",
    );
    expect(deleteUrl.searchParams.get("reply_deleted_at")).toBe("is.null");
    expect(calls[2]?.body).toMatchObject({
      replied_post_id: null,
      reply_text: null,
      reply_deleted_at: expect.any(String),
    });
    expect(calls[2]?.body).not.toHaveProperty("status");
  });

  it("ships reply ownership, claims, and cascade deletion in the Comments namespace", async () => {
    const sql = await readFile(
      new URL(
        "../supabase/migrations/20260715120000_engagement_reply_claim.sql",
        import.meta.url,
      ),
      "utf8",
    );
    expect(sql).toContain("'replying'");
    expect(sql).toContain("reply_claimed_at timestamptz");
    expect(sql).toContain("replied_at timestamptz");
    expect(sql).toMatch(/on delete cascade/i);
    expect(sql).toContain("commentsGrantState");
    expect(sql).toMatch(/where provider = 'instagram_comments'/i);
    expect(sql).not.toMatch(/update public\.connections/i);
    expect(sql).toContain("connections_instagram_comments_owner_idx");
    expect(sql).toContain("'pending', 'active', 'reconnect_required'");
    expect(sql).toMatch(/btrim\(credentials ->> 'instagramUserId'\) <> ''/i);
    expect(sql).toMatch(
      /delete from public\.engagement_events[\s\S]*api_key_fingerprint is null[\s\S]*connection_id is null/i,
    );
  });

  it("ships the follow-up Instagram account-owner invariant separately", async () => {
    const sql = await readFile(
      new URL(
        "../supabase/migrations/20260715121000_instagram_account_owner.sql",
        import.meta.url,
      ),
      "utf8",
    );
    expect(sql).toContain("connections_instagram_owner_account_idx");
    expect(sql).toMatch(/on public\.connections \(api_key_id,/i);
    expect(sql).toMatch(
      /where status = 'active'[\s\S]*provider = 'instagram'/i,
    );
    expect(sql).toMatch(/btrim\(credentials ->> 'instagramUserId'\) <> ''/i);
  });

  it("rebuilds Comments ownership without deleting legacy inbox history", async () => {
    const sql = await readFile(
      new URL(
        "../supabase/migrations/20260715200000_instagram_comments_app_namespace.sql",
        import.meta.url,
      ),
      "utf8",
    );
    expect(sql).toContain("connections_instagram_comments_owner_idx");
    expect(sql).toMatch(/where provider = 'instagram_comments'/i);
    expect(sql).not.toMatch(/delete from public\.connections/i);
    expect(sql).toMatch(
      /update public\.connections[\s\S]*status = 'revoked'[\s\S]*jsonb_build_object[\s\S]*legacyCommentsReconnectRequired[\s\S]*provider = 'instagram'[\s\S]*useCase'[\s\S]*comments[\s\S]*publishingGrantedViaOAuth'[\s\S]*publishingGrantState'[\s\S]*instagram_business_content_publish/i,
    );
    expect(sql).toMatch(
      /update public\.connections[\s\S]*commentsAccessToken[\s\S]*where provider = 'instagram'/i,
    );
    expect(sql).toContain("Publishing accessToken, scopes");
    expect(sql).toContain("jsonb_set(credentials, '{useCase}'");
  });

  it("preserves seeded Comments history and Publishing grants in migration order", async () => {
    const migrationFiles = [
      "20260715120000_engagement_reply_claim.sql",
      "20260715200000_instagram_comments_app_namespace.sql",
    ];
    const migrations = await Promise.all(
      migrationFiles.map(async (name) => ({
        name,
        sql: await readFile(
          new URL(`../supabase/migrations/${name}`, import.meta.url),
          "utf8",
        ),
      })),
    );
    expect(migrations.map(({ name }) => name)).toEqual(
      [...migrationFiles].sort(),
    );

    type SeedConnection = {
      id: string;
      provider: string;
      status: string;
      credentials: Record<string, unknown>;
    };
    const connections: SeedConnection[] = [
      {
        id: "legacy-comments",
        provider: "instagram",
        status: "active",
        credentials: {
          useCase: "comments",
          userId: "legacy-app-user",
          instagramUserId: "ig-1",
          username: "muse",
          commentsAccessToken: "comments-secret",
          commentsGrantState: "active",
          appScopedUserId: "legacy-app-user",
        },
      },
      {
        id: "publishing-sibling",
        provider: "instagram",
        status: "active",
        credentials: {
          useCase: "comments",
          instagramUserId: "ig-1",
          accessToken: "publishing-secret",
          scopes: [
            "instagram_business_basic",
            "instagram_business_content_publish",
          ],
          publishingGrantedViaOAuth: "true",
          publishingGrantState: "active",
          commentsAccessToken: "merged-comments-secret",
          commentsGrantState: "active",
        },
      },
    ];
    const events = [
      { id: "legacy-event", connectionId: "legacy-comments" },
      { id: "publishing-event", connectionId: "publishing-sibling" },
    ];
    let connectionDeleteCascades = false;

    for (const migration of migrations) {
      if (migration.name === migrationFiles[0]) {
        connectionDeleteCascades = /on delete cascade/i.test(migration.sql);
        continue;
      }

      expect(connectionDeleteCascades).toBe(true);
      expect(migration.sql).not.toMatch(/delete from public\.connections/i);
      const removedKeysSql = migration.sql.match(
        /credentials\s*-\s*array\[([\s\S]*?)\]::text\[\]/i,
      )?.[1];
      expect(removedKeysSql).toBeDefined();
      const removedKeys = Array.from(
        removedKeysSql!.matchAll(/'([^']+)'/g),
        (match) => match[1]!,
      );

      for (const connection of connections) {
        if (connection.provider !== "instagram") continue;
        const credentials = connection.credentials;
        const scopes = Array.isArray(credentials.scopes)
          ? credentials.scopes
          : [];
        const hasTrustedPublishingGrant =
          credentials.publishingGrantedViaOAuth === "true" &&
          ["active", "reconnect_required"].includes(
            String(credentials.publishingGrantState),
          ) &&
          scopes.includes("instagram_business_content_publish");

        if (
          credentials.useCase === "comments" &&
          !hasTrustedPublishingGrant
        ) {
          connection.status = "revoked";
          connection.credentials = {
            useCase: "comments",
            userId: credentials.userId,
            appScopedUserId: credentials.appScopedUserId,
            instagramUserId: credentials.instagramUserId,
            username: credentials.username,
            legacyCommentsReconnectRequired: true,
            legacyCommentsRedactedAt: "migration-time",
          };
        }

        for (const key of removedKeys) {
          delete connection.credentials[key];
        }
        if (
          connection.credentials.publishingGrantedViaOAuth === "true" &&
          connection.credentials.useCase === "comments"
        ) {
          connection.credentials.useCase = "publishing";
        }
      }
    }

    const legacy = connections.find(({ id }) => id === "legacy-comments")!;
    expect(legacy.status).toBe("revoked");
    expect(legacy.credentials).toMatchObject({
      useCase: "comments",
      userId: "legacy-app-user",
      appScopedUserId: "legacy-app-user",
      instagramUserId: "ig-1",
      username: "muse",
      legacyCommentsReconnectRequired: true,
    });
    expect(legacy.credentials).not.toHaveProperty("commentsAccessToken");
    expect(legacy.credentials).not.toHaveProperty("accessToken");
    expect(legacy.credentials).not.toHaveProperty("scopes");
    expect(legacy.credentials).not.toHaveProperty("commentsScopes");

    const publishing = connections.find(
      ({ id }) => id === "publishing-sibling",
    )!;
    expect(publishing.status).toBe("active");
    expect(publishing.credentials).toMatchObject({
      useCase: "publishing",
      accessToken: "publishing-secret",
      scopes: [
        "instagram_business_basic",
        "instagram_business_content_publish",
      ],
      publishingGrantedViaOAuth: "true",
      publishingGrantState: "active",
    });
    expect(publishing.credentials).not.toHaveProperty("commentsAccessToken");
    expect(publishing.credentials).not.toHaveProperty("commentsGrantState");

    expect(events).toEqual([
      { id: "legacy-event", connectionId: "legacy-comments" },
      { id: "publishing-event", connectionId: "publishing-sibling" },
    ]);
    expect(connections.map(({ id }) => id)).toContain("legacy-comments");
  });
});

describe("createMetaEngagementTargetResolver", () => {
  it("matches a Page id inside a connection's pages[] to its connection + api key", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const created = await connectionsStore.create({
      apiKeyId: "key_owner",
      provider: "meta",
      handle: "Owner",
      credentials: {
        userAccessToken: "u",
        pages: [
          {
            id: "page_123",
            name: "Sample Signal",
            accessToken: "page-token-abc",
            instagramBusinessAccount: {
              id: "ig_456",
              username: "samplesignal",
            },
          },
        ],
        defaultPageId: "page_123",
      },
    });

    const resolver = createMetaEngagementTargetResolver(connectionsStore);
    const byPage = await resolver("page_123");
    expect(byPage).toEqual([{
      connectionId: created.id,
      apiKeyFingerprint: "key_owner",
      pageId: "page_123",
    }]);

    const byIgAccount = await resolver("ig_456");
    expect(byIgAccount).toEqual([{
      connectionId: created.id,
      apiKeyFingerprint: "key_owner",
      pageId: "page_123",
    }]);
  });

  it("gives every key that connected the Page its own target", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const credentials = {
      userAccessToken: "u",
      pages: [{ id: "page_123", name: "Shared", accessToken: "page-token" }],
    };
    const keyA = await connectionsStore.create({ apiKeyId: "key_a", provider: "meta", handle: "A", credentials });
    const keyB = await connectionsStore.create({ apiKeyId: "key_b", provider: "meta", handle: "B", credentials });
    const targets = await createMetaEngagementTargetResolver(connectionsStore)("page_123");
    expect(targets.map((t) => [t.apiKeyFingerprint, t.connectionId]).sort()).toEqual(
      [["key_a", keyA.id], ["key_b", keyB.id]].sort(),
    );
  });

  it("returns no targets for an unmatched id", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const resolver = createMetaEngagementTargetResolver(connectionsStore);
    expect(await resolver("no_such_page")).toEqual([]);
  });

  it("returns no targets when the connections store doesn't implement listByProvider", async () => {
    const resolver = createMetaEngagementTargetResolver(undefined);
    expect(await resolver("page_123")).toEqual([]);
  });
});

describe("createInstagramEngagementTargetResolver", () => {
  const commentCredentials = (
    state: "pending" | "active" | "reconnect_required",
    overrides: Record<string, unknown> = {},
  ) => ({
    accessToken: "comments-token",
    commentsAccessToken: "comments-token",
    userId: "app-user",
    appScopedUserId: "app-user",
    instagramUserId: "ig-professional",
    commentsGrantedViaOAuth: state !== "pending",
    commentsGrantState: state,
    commentsExpiresAt: Date.now() + 60_000,
    commentsScopes: [
      "instagram_business_basic",
      "instagram_business_manage_comments",
    ],
    useCase: "comments",
    ...overrides,
  });

  it("requires OAuth provenance, exact comment scopes, and a dedicated token", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: "owner",
      provider: "instagram",
      handle: "partial comments grant",
      credentials: {
        accessToken: "publishing-token",
        userId: "app-user",
        appScopedUserId: "app-user",
        instagramUserId: "ig-professional",
        commentsGrantedViaOAuth: true,
        commentsScopes: [
          "instagram_business_basic",
          "instagram_business_manage_comments",
        ],
      },
    });

    const resolver = createInstagramEngagementTargetResolver(connectionsStore);
    await expect(resolver("ig-professional")).resolves.toEqual([]);
  });

  it("resolves only a currently unexpired active standalone grant", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const active = await connectionsStore.create({
      apiKeyId: "owner",
      provider: "instagram_comments",
      handle: "active",
      credentials: commentCredentials("active"),
    });
    const resolver = createInstagramEngagementTargetResolver(connectionsStore);
    await expect(resolver("ig-professional")).resolves.toEqual([{
      connectionId: active.id,
      apiKeyFingerprint: "owner",
      pageId: "ig-professional",
    }]);
  });

  it("fails retryably for an expired or reconnect-required reserved owner", async () => {
    for (const credentials of [
      commentCredentials("active", { commentsExpiresAt: Date.now() - 1 }),
      commentCredentials("reconnect_required"),
    ]) {
      const connectionsStore = createMemoryConnectionsStore();
      await connectionsStore.create({
        apiKeyId: "owner",
        provider: "instagram_comments",
        handle: "unavailable",
        credentials,
      });
      const resolver =
        createInstagramEngagementTargetResolver(connectionsStore);
      await expect(resolver("ig-professional")).rejects.toThrow(
        /pending activation or requires reconnect/i,
      );
    }
  });

  it("delivers to every key with an active grant, skipping a key still activating", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const keyA = await connectionsStore.create({
      apiKeyId: "key-a",
      provider: "instagram_comments",
      handle: "a",
      credentials: commentCredentials("active"),
    });
    const keyB = await connectionsStore.create({
      apiKeyId: "key-b",
      provider: "instagram_comments",
      handle: "b",
      credentials: commentCredentials("active"),
    });
    await connectionsStore.create({
      apiKeyId: "key-pending",
      provider: "instagram_comments",
      handle: "pending",
      credentials: commentCredentials("pending"),
    });
    const resolver = createInstagramEngagementTargetResolver(connectionsStore);
    const targets = await resolver("ig-professional");
    expect(targets.map((t) => [t.apiKeyFingerprint, t.connectionId]).sort()).toEqual(
      [["key-a", keyA.id], ["key-b", keyB.id]].sort(),
    );
  });

  it("chooses a deterministic active row when pending duplicates share its owner", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const active = await connectionsStore.create({
      apiKeyId: "same-owner",
      provider: "instagram_comments",
      handle: "active",
      credentials: commentCredentials("active"),
    });
    await connectionsStore.create({
      apiKeyId: "same-owner",
      provider: "instagram_comments",
      handle: "pending",
      credentials: commentCredentials("pending"),
    });
    const resolver = createInstagramEngagementTargetResolver(connectionsStore);
    await expect(resolver("ig-professional")).resolves.toMatchObject([{
      connectionId: active.id,
      apiKeyFingerprint: "same-owner",
    }]);
  });
});

describe("createInstagramMessagesTargetResolver", () => {
  const messageCredentials = (
    state: "pending" | "active" | "reconnect_required",
  ) => ({
    messagesAccessToken: "messages-token",
    messagesExpiresAt: Date.now() + 60_000,
    userId: "messages-app-user",
    appScopedUserId: "messages-app-user",
    instagramUserId: "ig-professional",
    messagesScopes: [
      "instagram_business_basic",
      "instagram_business_manage_messages",
    ],
    messagesGrantedViaOAuth: state !== "pending",
    messagesGrantState: state,
    useCase: "messages",
  });

  it.each(["pending", "reconnect_required"] as const)(
    "fails retryably instead of dropping a %s owner match",
    async (state) => {
      const connectionsStore = createMemoryConnectionsStore();
      await connectionsStore.create({
        apiKeyId: "owner",
        provider: "instagram_messages",
        handle: "messages",
        credentials: messageCredentials(state),
      });
      const resolver = createInstagramMessagesTargetResolver(connectionsStore);
      await expect(resolver("ig-professional")).rejects.toThrow(
        /pending activation or requires reconnect/i,
      );
    },
  );

  it("resolves only an unexpired active Messages grant", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "owner",
      provider: "instagram_messages",
      handle: "messages",
      credentials: messageCredentials("active"),
    });
    const resolver = createInstagramMessagesTargetResolver(connectionsStore);
    await expect(resolver("ig-professional")).resolves.toEqual([{
      connectionId: connection.id,
      apiKeyFingerprint: "owner",
      pageId: "ig-professional",
      instagramMessagesAccessToken: "messages-token",
    }]);
  });

  it("never falls back to publishing or Comments tokens", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    for (const provider of ["instagram", "instagram_comments"] as const) {
      await connectionsStore.create({
        apiKeyId: "owner",
        provider,
        handle: provider,
        credentials: {
          accessToken: `${provider}-token`,
          commentsAccessToken: `${provider}-token`,
          userId: "sibling-app-user",
          appScopedUserId: "sibling-app-user",
          instagramUserId: "ig-professional",
          commentsGrantedViaOAuth: true,
          commentsGrantState: "active",
          commentsExpiresAt: Date.now() + 60_000,
          commentsScopes: [
            "instagram_business_basic",
            "instagram_business_manage_comments",
          ],
          useCase: provider === "instagram_comments" ? "comments" : "publishing",
        },
      });
    }
    const resolver = createInstagramMessagesTargetResolver(connectionsStore);
    await expect(resolver("ig-professional")).resolves.toEqual([]);
  });
});
