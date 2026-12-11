import { describe, expect, it, vi } from "vitest";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createSupabaseRuntimeStore } from "../src/lib/supabase-runtime-store.js";

describe("runtime stores", () => {
  it("exposes only the stored Facebook Page selector in both history stores", async () => {
    const cases = [
      { platform: "facebook" as const, pageId: "page_original", expected: "page_original" },
      { platform: "facebook" as const, pageId: undefined, expected: null },
      { platform: "pinterest" as const, pageId: "board_private", expected: null },
    ];
    const memory = createMemoryRuntimeStore();
    for (const fixture of cases) {
      const original = { accountId: "connection_original", platform: fixture.platform, text: "Fixture", ...(fixture.pageId ? { pageId: fixture.pageId } : {}) };
      const job = await memory.createPendingPublish(original);
      const memoryPost = (await memory.listPosts()).find((post) => post.jobId === job.id);
      const supabase = createSupabaseRuntimeStore({
        url: "https://example.supabase.co", serviceRoleKey: "test-service-role",
        fetchImpl: (async () => jsonResponse([{
          id: "job_fixture", account_id: "connection_original", platform: fixture.platform,
          text: "Fixture", status: "failed", provider: "meta", original_request: original,
        }])) as typeof fetch,
      });
      expect(memoryPost?.originalPageId).toBe(fixture.expected);
      expect((await supabase.listPosts())[0]?.originalPageId).toBe(fixture.expected);
    }
  });

  it("keeps the memory runtime store contract asynchronous and durable within a process", async () => {
    const store = createMemoryRuntimeStore();
    const job = await store.createPendingPublish({
      accountId: "acct_test",
      platform: "instagram",
      text: "Post copy here",
      mediaUrls: ["https://example.com/image.jpg"],
      scheduledAt: null
    });

    await store.markPublishSucceeded(job.id, {
      ok: true,
      provider: "mock",
      providerPostId: "post_123",
      status: "queued"
    });

    expect(await store.listJobs()).toMatchObject([
      {
        id: job.id,
        accountId: "acct_test",
        providerPostId: "post_123",
        status: "queued"
      }
    ]);
    expect(await store.listPosts()).toMatchObject([
      {
        id: "post_123",
        jobId: job.id,
        accountId: "acct_test",
        providerPostId: "post_123"
      }
    ]);
  });

  it("does not retain Pinterest Board or Pin identifiers in memory runtime state", async () => {
    const store = createMemoryRuntimeStore();
    const job = await store.createPendingPublish({
      accountId: "conn-pinterest",
      connectionId: "conn-pinterest",
      platform: "pinterest",
      pageId: "123456789",
      text: "Pin copy",
      subject: "Pin title",
      mediaUrls: ["https://example.com/pin.jpg"],
      scheduledAt: null,
    });
    await store.markPublishSucceeded(job.id, {
      ok: true,
      provider: "pinterest",
      providerPostId: "pin_api_returned",
      status: "published",
    });

    const stored = await store.getJob?.(job.id);
    expect(stored?.originalRequest).not.toHaveProperty("pageId");
    expect(stored?.providerPostId).toBeNull();
    expect((await store.listPosts())[0]?.providerPostId).toBeNull();
  });

  it("compares offset scheduledAt values by instant in the memory store", async () => {
    const store = createMemoryRuntimeStore();
    const job = await store.createPendingPublish({
      accountId: "acct_test",
      platform: "twitter",
      text: "Offset schedule",
      mediaUrls: [],
      scheduledAt: "2026-07-26T09:00:00-07:00",
    });
    await store.markPublishScheduled?.(job.id);

    await expect(
      store.listDueScheduled?.(10, new Date("2026-07-26T16:00:01.000Z")),
    ).resolves.toHaveLength(1);
    await expect(
      store.claimScheduledPublish?.(
        job.id,
        new Date("2026-07-26T16:00:01.000Z"),
      ),
    ).resolves.toMatchObject({ id: job.id, status: "queued" });
  });

  it("hard-deletes jobs and derived post history by connection id", async () => {
    const store = createMemoryRuntimeStore();
    for (const [accountId, connectionId] of [
      ["meta_connection", "meta_connection"],
      ["page_target_123", "meta_connection"],
      ["other_connection", "other_connection"],
    ] as const) {
      const job = await store.createPendingPublish({
        accountId,
        connectionId,
        platform: connectionId === "meta_connection" ? "instagram" : "bluesky",
        text: `${accountId} content`,
        mediaUrls: [`https://example.com/${accountId}.jpg`],
      });
      await store.markPublishSucceeded(job.id, {
        ok: true,
        provider: "mock",
        providerPostId: `${accountId}_post`,
        status: "published",
      });
    }

    await expect(
      store.deleteByAccountIds?.(["meta_connection"]),
    ).resolves.toBe(2);
    expect((await store.listJobs()).map((job) => job.accountId)).toEqual([
      "other_connection",
    ]);
    expect((await store.listPosts()).map((post) => post.accountId)).toEqual([
      "other_connection",
    ]);
  });

  it("writes publish jobs and published posts through Supabase REST", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const normalizedUrl = String(url);
      calls.push({ url: normalizedUrl, init: init ?? {} });
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (normalizedUrl.includes("/publish_jobs") && init?.method === "POST") {
        return jsonResponse(body);
      }

      if (normalizedUrl.includes("/publish_jobs") && init?.method === "PATCH") {
        return jsonResponse([
          {
            id: "job_test",
            ordinary_usage_recorded: false,
            strict_publish: false,
            original_request: { accountId: "acct_test", platform: "instagram" },
            api_key_id: "test-key",
            account_id: "acct_test",
            platform: "instagram",
            text: "Post copy here",
            media_urls: [],
            scheduled_at: null,
            status: body.status,
            provider: body.provider,
            provider_post_id: body.provider_post_id,
            error_message: body.error_message,
            created_at: "2026-05-04T00:00:00.000Z",
            updated_at: body.updated_at
          }
        ]);
      }

      if (normalizedUrl.includes("/published_posts") && init?.method === "POST") {
        return jsonResponse(body);
      }

      return jsonResponse([]);
    };

    const store = createSupabaseRuntimeStore({
      url: "https://example.supabase.co/",
      serviceRoleKey: "service-role-key",
      fetchImpl: fetchImpl as typeof fetch
    });

    const job = await store.createPendingPublish({
      accountId: "acct_test",
      platform: "instagram",
      text: "Post copy here",
      mediaUrls: [],
      scheduledAt: null
    });
    await store.markPublishSucceeded(job.id, {
      ok: true,
      provider: "mock",
      providerPostId: "post_123",
      status: "queued"
    });

    expect(calls.map((call) => `${call.init.method} ${new URL(call.url).pathname}`)).toEqual([
      "POST /rest/v1/publish_jobs",
      "PATCH /rest/v1/publish_jobs",
      "POST /rest/v1/published_posts"
    ]);
    expect(calls[0].init.headers).toMatchObject({
      apikey: "service-role-key",
      Authorization: "Bearer service-role-key",
      Prefer: "return=representation"
    });

    const publishedPostBody = JSON.parse(String(calls[2].init.body));
    expect(publishedPostBody).toEqual([{
      job_id: "job_test",
      account_id: "acct_test",
      platform: "instagram",
      text: "Post copy here",
      media_urls: [],
      scheduled_at: null,
      status: "queued",
      provider: "mock",
      provider_post_id: "post_123",
      error_message: null,
      created_at: "2026-05-04T00:00:00.000Z",
      updated_at: expect.any(String),
    }]);
  });

  it("lists and atomically finalizes queued provider receipts in Supabase", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const queuedRow = {
      id: "job_async",
      account_id: "conn-1",
      platform: "tiktok",
      text: "Async post",
      media_urls: ["https://example.com/video.mp4"],
      scheduled_at: null,
      status: "queued",
      provider: "tiktok",
      provider_post_id: "publish-1",
      error_message: null,
      api_key_id: "key-1",
      created_at: "2026-07-27T00:00:00.000Z",
      updated_at: "2026-07-27T00:01:00.000Z",
      original_request: {
        accountId: "conn-1",
        connectionId: "conn-1",
        platform: "tiktok",
        text: "Async post",
      },
      retry_count: 0,
      last_retried_at: null,
    };
    const fetchImpl = vi.fn(
      async (
        url: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const normalizedUrl = String(url);
        calls.push({ url: normalizedUrl, init: init ?? {} });
        if (
          normalizedUrl.includes("/publish_jobs") &&
          init?.method === "GET"
        ) {
          return jsonResponse([queuedRow]);
        }
        if (
          normalizedUrl.includes("/publish_jobs") &&
          init?.method === "PATCH"
        ) {
          const body = JSON.parse(String(init.body));
          return jsonResponse([{ ...queuedRow, ...body }]);
        }
        if (
          normalizedUrl.includes("/published_posts") &&
          init?.method === "POST"
        ) {
          return jsonResponse(JSON.parse(String(init.body)));
        }
        return jsonResponse([]);
      },
    );
    const store = createSupabaseRuntimeStore({
      url: "https://example.supabase.co/",
      serviceRoleKey: "service-role-key",
      fetchImpl: fetchImpl as typeof fetch,
    });

    await expect(
      store.listPendingProviderReceipts?.(["tiktok"], 10),
    ).resolves.toMatchObject([
      { id: "job_async", status: "queued", providerPostId: "publish-1" },
    ]);
    await expect(
      store.reconcilePublishOutcome?.("job_async", "publish-1", {
        status: "published",
      }),
    ).resolves.toMatchObject({
      id: "job_async",
      status: "published",
      providerPostId: "publish-1",
      errorMessage: null,
    });

    const listUrl = new URL(calls[0].url);
    expect(listUrl.searchParams.get("status")).toBe("eq.queued");
    expect(listUrl.searchParams.get("provider_post_id")).toBe("not.is.null");
    expect(listUrl.searchParams.get("provider")).toBe("in.(tiktok)");
    const finalizeUrl = new URL(calls[1].url);
    expect(finalizeUrl.searchParams.get("id")).toBe("eq.job_async");
    expect(finalizeUrl.searchParams.get("status")).toBe("eq.queued");
    expect(finalizeUrl.searchParams.get("provider_post_id")).toBe(
      "eq.publish-1",
    );
    expect(calls.map((call) => call.init.method)).toEqual([
      "GET",
      "PATCH",
      "POST",
    ]);
  });

  it("does not retain Pinterest Board or Pin identifiers in Supabase rows", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let createdRow: Record<string, unknown> | undefined;
    const fetchImpl = async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const normalizedUrl = String(url);
      calls.push({ url: normalizedUrl, init: init ?? {} });
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (normalizedUrl.includes("/publish_jobs") && init?.method === "POST") {
        createdRow = body[0];
        return jsonResponse(body);
      }
      if (normalizedUrl.includes("/publish_jobs") && init?.method === "PATCH") {
        return jsonResponse([{ ...createdRow, ...body }]);
      }
      if (normalizedUrl.includes("/published_posts") && init?.method === "POST") {
        return jsonResponse(body);
      }
      return jsonResponse([]);
    };
    const store = createSupabaseRuntimeStore({
      url: "https://example.supabase.co/",
      serviceRoleKey: "service-role-key",
      fetchImpl: fetchImpl as typeof fetch,
    });

    const job = await store.createPendingPublish({
      accountId: "conn-pinterest",
      connectionId: "conn-pinterest",
      platform: "pinterest",
      pageId: "123456789",
      text: "Pin copy",
      subject: "Pin title",
      mediaUrls: ["https://example.com/pin.jpg"],
      scheduledAt: null,
    });
    await store.markPublishSucceeded(job.id, {
      ok: true,
      provider: "pinterest",
      providerPostId: "pin_api_returned",
      status: "published",
    });

    const createBody = JSON.parse(String(calls[0]?.init.body));
    const successBody = JSON.parse(String(calls[1]?.init.body));
    const historyBody = JSON.parse(String(calls[2]?.init.body));
    expect(createBody[0].original_request).not.toHaveProperty("pageId");
    expect(successBody.provider_post_id).toBeNull();
    expect(historyBody[0].provider_post_id).toBeNull();
  });

  it("deletes Supabase publish jobs by connection id so post mirrors cascade", async () => {
    let capturedUrl = "";
    let capturedMethod = "";
    const store = createSupabaseRuntimeStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedMethod = String(init?.method);
        return jsonResponse([{ id: "job_meta" }, { id: "job_meta_page" }]);
      }) as typeof fetch,
    });

    await expect(
      store.deleteByAccountIds?.(
        ["conn_meta", "conn_threads"],
        ["page_legacy"],
      ),
    ).resolves.toBe(2);
    expect(capturedMethod).toBe("DELETE");
    expect(new URL(capturedUrl).searchParams.get("or")).toBe(
      "(account_id.in.(conn_meta,conn_threads),original_request->>connectionId.in.(conn_meta,conn_threads),and(account_id.in.(page_legacy),platform.in.(facebook,instagram),original_request->>connectionId.is.null))",
    );
  });

  it("claims Supabase scheduled jobs with an atomic status and due-time fence", async () => {
    const calls: string[] = [];
    const cutoff = new Date("2026-07-26T12:00:00.000Z");
    const store = createSupabaseRuntimeStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (url: string | URL | Request) => {
        calls.push(String(url));
        if (calls.length > 1) return jsonResponse([]);
        return jsonResponse([
          {
            id: "job_due",
            account_id: "acct_test",
            platform: "twitter",
            text: "Due",
            media_urls: [],
            scheduled_at: "2026-07-26T11:59:00.000Z",
            status: "queued",
            provider: "pending",
            provider_post_id: null,
            error_message: null,
            api_key_id: "key_1",
            created_at: "2026-07-26T11:00:00.000Z",
            updated_at: "2026-07-26T12:00:00.000Z",
            original_request: null,
            retry_count: 0,
            last_retried_at: null,
          },
        ]);
      }) as typeof fetch,
    });

    await expect(
      store.claimScheduledPublish?.("job_due", cutoff),
    ).resolves.toMatchObject({ id: "job_due", status: "queued" });
    await expect(
      store.claimScheduledPublish?.("job_due", cutoff),
    ).resolves.toBeUndefined();

    const claimUrl = new URL(calls[0] ?? "");
    expect(claimUrl.searchParams.get("id")).toBe("eq.job_due");
    expect(claimUrl.searchParams.get("status")).toBe("eq.scheduled");
    expect(claimUrl.searchParams.get("scheduled_at")).toBe(
      "lte.2026-07-26T12:00:00.000Z",
    );
  });

  it("scopes Supabase job reads and cancellation to the durable key", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const row = {
      id: "job_future",
      account_id: "conn_x",
      platform: "twitter",
      text: "Future",
      media_urls: [],
      scheduled_at: "2030-01-02T03:04:00.000Z",
      status: "scheduled",
      provider: "twitter",
      provider_post_id: null,
      error_message: null,
      api_key_id: "key_owner",
      created_at: "2026-07-27T00:00:00.000Z",
      updated_at: "2026-07-27T00:00:00.000Z",
      original_request: null,
      retry_count: 0,
      last_retried_at: null,
    };
    const store = createSupabaseRuntimeStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (
        url: string | URL | Request,
        init?: RequestInit,
      ) => {
        calls.push({ url: String(url), init: init ?? {} });
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        return jsonResponse([
          {
            ...row,
            ...body,
          },
        ]);
      }) as typeof fetch,
    });

    await expect(
      store.getJobForApiKey?.("job_future", "key_owner"),
    ).resolves.toMatchObject({ id: "job_future", status: "scheduled" });
    await expect(
      store.cancelScheduledPublish?.("job_future", "key_owner"),
    ).resolves.toMatchObject({
      id: "job_future",
      status: "canceled",
      errorMessage: "Canceled before dispatch.",
    });

    for (const call of calls) {
      const url = new URL(call.url);
      expect(url.searchParams.get("id")).toBe("eq.job_future");
      expect(url.searchParams.get("api_key_id")).toBe("eq.key_owner");
    }
    const cancelUrl = new URL(calls[1]?.url ?? "");
    expect(cancelUrl.searchParams.get("status")).toBe("eq.scheduled");
    expect(calls[1]?.init.method).toBe("PATCH");
  });

  it("surfaces Supabase error details for production troubleshooting", async () => {
    const fetchImpl = async (): Promise<Response> => {
      return new Response(JSON.stringify({ message: "relation publish_jobs does not exist", code: "42P01" }), {
        status: 404,
        headers: { "Content-Type": "application/json" }
      });
    };

    const store = createSupabaseRuntimeStore({
      url: "https://example.supabase.co/",
      serviceRoleKey: "service-role-key",
      fetchImpl: fetchImpl as typeof fetch
    });

    await expect(
      store.createPendingPublish({
        accountId: "acct_test",
        platform: "instagram",
        text: "Post copy here",
        mediaUrls: [],
        scheduledAt: null
      })
    ).rejects.toThrow('Supabase POST publish_jobs failed: 404: {"message":"relation publish_jobs does not exist","code":"42P01"}');
  });

  it("maps Supabase publish_jobs rows for post history without replacing row ids with provider post ids", async () => {
    const fetchImpl = async (url: string | URL | Request): Promise<Response> => {
      const normalizedUrl = String(url);

      // listPosts now reads the live publish_jobs log (the source of truth),
      // not the lagging published_posts mirror.
      if (normalizedUrl.includes("/publish_jobs")) {
        return jsonResponse([
          {
            id: "job_test",
            account_id: "acct_test",
            platform: "instagram",
            text: "Post copy here",
            media_urls: ["https://example.com/image.jpg"],
            scheduled_at: null,
            status: "published",
            provider: "mock",
            provider_post_id: "post_123",
            error_message: null,
            api_key_id: null,
            created_at: "2026-05-04T00:00:00.000Z",
            updated_at: "2026-05-04T00:01:00.000Z"
          }
        ]);
      }

      return jsonResponse([]);
    };

    const store = createSupabaseRuntimeStore({
      url: "https://example.supabase.co/",
      serviceRoleKey: "service-role-key",
      fetchImpl: fetchImpl as typeof fetch
    });

    await expect(store.listPosts()).resolves.toEqual([
      {
        id: "job_test",
        jobId: "job_test",
        accountId: "acct_test",
        platform: "instagram",
        text: "Post copy here",
        mediaUrls: ["https://example.com/image.jpg"],
        scheduledAt: null,
        status: "published",
        provider: "mock",
        privateValidation: false,
        providerPostId: "post_123",
        errorMessage: null,
        replayAvailable: false,
        originalPageId: null,
        originalConnectionId: null,
        retryCount: 0,
        lastRetriedAt: null,
        apiKeyId: null,
        createdAt: "2026-05-04T00:00:00.000Z",
        updatedAt: "2026-05-04T00:01:00.000Z"
      }
    ]);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}
it('Supabase applies owned-media exclusion before bounded scheduled selection, only when requested',async()=>{
 const fetchImpl=vi.fn<typeof fetch>(async()=>new Response('[]',{status:200,headers:{'content-type':'application/json'}}));
 const store=createSupabaseRuntimeStore({url:'https://fixture.supabase.co',serviceRoleKey:'synthetic',fetchImpl});
 await store.listDueScheduled!(1,new Date('2026-11-01T00:00:00Z'),{excludeOwnedMedia:true});
 const filtered=new URL(String(fetchImpl.mock.calls[0]?.[0]));
 expect(filtered.searchParams.get('limit')).toBe('1');
 expect(filtered.searchParams.get('or')).toBe('(original_request->mediaAssetIds.is.null,original_request->mediaAssetIds.eq.[])');
 await store.listDueScheduled!(1,new Date('2026-11-01T00:00:00Z'));
 expect(new URL(String(fetchImpl.mock.calls[1]?.[0])).searchParams.has('or')).toBe(false);
});
