import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import {
  createMemoryMcpPublishClaimStore,
  type McpPublishClaimStore,
} from "../src/lib/mcp-publish-claim-store.js";
import {
  HOSTED_TOOL_DESCRIPTIONS,
  createRemoteMcpRouter,
  type VerifiedMcpPrincipal,
} from "../src/mcp/remote.js";
import { createMcpInternalGrantBroker } from "../src/mcp/internal-grant.js";
import { createMcpPreflightReceiptManager } from "../src/mcp/preflight-receipt.js";

const ORIGIN = "https://socialfanout.example";
const SUPABASE = "https://project.supabase.co";
const TOKEN = "verified-resource-token";

describe("remote Social Fanout MCP transport", () => {
  it("publishes path-aware OAuth metadata and an exact bearer challenge", async () => {
    const { app } = setup();

    const metadata = await request(app)
      .get("/.well-known/oauth-protected-resource/mcp")
      .expect(200);
    expect(metadata.body).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: [`${SUPABASE}/auth/v1`],
      scopes_supported: ["openid", "email", "profile"],
      bearer_methods_supported: ["header"],
      resource_name: "Social Fanout",
    });

    const denied = await legacyPost(app)
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      })
      .expect(401);
    expect(denied.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`,
    );
    expect(denied.body.error.code).toBe(-32001);
  });

  it("serves a legacy 2025 initialize with explicit publishing safety", async () => {
    const { app } = setup();
    const response = await legacyPost(app, TOKEN)
      .send({
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "review-client", version: "1.0.0" },
        },
      })
      .expect(200);

    const body = mcpBody(response);
    expect(body.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "socialfanout-mcp" },
    });
    expect(body.result.instructions).toContain("dryRun=true first");
    expect(body.result.instructions).toContain("explicitly confirms");
  });

  it("advertises ordinary tools plus read-only first-comment discovery while OFF", async () => {
    const { app } = setup();
    const response = await legacyPost(app, TOKEN)
      .set("MCP-Protocol-Version", "2025-03-26")
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
      .expect(200);

    const tools = mcpBody(response).result.tools as Array<Record<string, any>>;
    expect(tools.map((tool) => tool.name)).toEqual([
      "fanout_first_comment_capability", "fanout_first_comment_status",
      "fanout_health",
      "fanout_list_providers",
      "fanout_list_connections",
      "fanout_publishing_capabilities",
      "fanout_list_posts",
      "fanout_get_job",
      "fanout_cancel_job",
      "fanout_start_oauth",
      "fanout_publish_post",
    ]);
    for (const tool of tools) {
      expect(typeof tool.title, tool.name).toBe("string");
      expect(tool.annotations.title, tool.name).toBe(tool.title);
      expect(typeof tool.annotations.readOnlyHint, tool.name).toBe("boolean");
      expect(typeof tool.annotations.openWorldHint, tool.name).toBe("boolean");
      expect(typeof tool.annotations.destructiveHint, tool.name).toBe("boolean");
      expect(tool.inputSchema.properties.apiKeyId, tool.name).toBeUndefined();
    }
    expect(
      tools.find((tool) => tool.name === "fanout_publish_post")?.inputSchema
        .properties.confirmationToken,
    ).toMatchObject({ type: "string" });
    expect(
      tools.find((tool) => tool.name === "fanout_publish_post")?.inputSchema
        .properties.requestKey,
    ).toBeUndefined();
    expect(
      tools.find((tool) => tool.name === "fanout_publish_post")?.inputSchema
        .properties.connectionId.description,
    ).toContain("must equal accountId");
    const hostedDryRunNote = tools.find((tool) => tool.name === "fanout_publish_post")?.inputSchema
      .properties.dryRun.description as string;
    expect(hostedDryRunNote).toContain("returns a confirmationToken");
    expect(hostedDryRunNote).not.toMatch(/\b(send|call|use|always|never|must)\b/i);
    expect(
      tools.find((tool) => tool.name === "fanout_list_posts")?.inputSchema
        .properties.confirmationToken,
    ).toBeUndefined();
    for (const name of ["fanout_publish_post", "fanout_cancel_job", "fanout_first_comment_status"]) {
      expect(tools.find((tool) => tool.name === name)?.description, name).toBe(
        HOSTED_TOOL_DESCRIPTIONS[name],
      );
    }
    expect(
      tools.find((tool) => tool.name === "fanout_health")?.description,
    ).toBe("Check Social Fanout API health.");
  });

  it.each([false, true])("rejects local requestKey metadata before hosted dispatch in protocol modern=%s", async (modern) => {
    const { app, fetchMock } = setup();
    const args = { accountId: "conn_1", platform: "bluesky", text: "Approved", dryRun: true, requestKey: "caller-local-key" };
    const response = await legacyPost(app, TOKEN)
      .set("MCP-Protocol-Version", modern ? "2026-07-28" : "2025-03-26")
      .set("Mcp-Method", "tools/call")
      .send({ jsonrpc: "2.0", id: "local-key-on-hosted", method: "tools/call", params: {
        name: "fanout_publish_post", arguments: args,
        ...(modern ? { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } : {}),
      } }).expect(modern ? 400 : 200);
    const result = mcpBody(response);
    expect(result.result?.isError === true || result.error !== undefined).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cannot use a local key to override a hosted generated key or escape an uncertain claim", async () => {
    const apiCalls: Array<{ key: string | null; body: Record<string, unknown> }> = [];
    const { app } = setup({ apiResponder: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      apiCalls.push({ key: new Headers(init?.headers).get("Idempotency-Key"), body });
      return Response.json(body.dryRun === true ? { ok: true } : { ok: false, error: { message: "Synthetic uncertainty" } }, { status: body.dryRun === true ? 200 : 503 });
    } });
    const args = { accountId: "conn_1", platform: "bluesky", text: "Exact approved command" };
    const preflight = await callTool(app, "fanout_publish_post", { ...args, dryRun: true });
    const { confirmationToken } = JSON.parse(mcpBody(preflight).result.content[0].text);
    const first = await callTool(app, "fanout_publish_post", { ...args, confirmationToken });
    expect(mcpBody(first).result.isError).toBe(true);
    for (const requestKey of ["caller-key-one", "caller-key-two"]) {
      const changed = await callTool(app, "fanout_publish_post", { ...args, confirmationToken, requestKey });
      expect(mcpBody(changed).result.isError).toBe(true);
    }
    const retry = await callTool(app, "fanout_publish_post", { ...args, confirmationToken });
    expect(mcpBody(retry).result.content[0].text).toContain("outcome is still in progress or unknown");
    expect(apiCalls).toHaveLength(2);
    expect(apiCalls[0].key).toBeNull();
    expect(apiCalls[1].key).toMatch(/^mcp-confirm:[a-f0-9]{64}$/);
    expect(apiCalls[1].body).not.toHaveProperty("requestKey");
    expect(apiCalls[1].body).not.toHaveProperty("idempotencyKey");
    expect(apiCalls[1].body).not.toHaveProperty("confirmationToken");
  });

  it("uses only the key durably bound to the verified OAuth grant", async () => {
    const apiCalls: Array<{ url: string; headers: Headers }> = [];
    const { app, internalGrantBroker } = setup({
      apiResponder: async (url, init) => {
        apiCalls.push({ url, headers: new Headers(init?.headers) });
        return Response.json({ ok: true, providers: [] });
      },
    });

    const response = await callTool(app, "fanout_list_providers", {});
    expect(mcpBody(response).result.isError).not.toBe(true);
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0].url).toBe(`${ORIGIN}/v1/providers`);
    const internalAuthorization = apiCalls[0].headers.get("authorization");
    expect(internalAuthorization).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
    expect(internalAuthorization).not.toBe(`Bearer ${TOKEN}`);
    expect(apiCalls[0].headers.get("x-api-key")).toBe("id:key-primary");
    await expect(
      internalGrantBroker.resolve(
        internalAuthorization!.slice("Bearer ".length),
        "key-primary",
      ),
    ).resolves.toBeUndefined();
  });

  it("removes transactional upgrade links from remote tool errors", async () => {
    const { app } = setup({
      apiResponder: async () =>
        Response.json(
          {
            ok: false,
            error: {
              code: "plan_limit_exceeded",
              message: "This plan has reached its limit.",
              upgrade_url:
                "https://socialfanout.com/signup?plan=builder&ref=g1-402",
            },
          },
          { status: 402 },
        ),
    });

    const response = await callTool(app, "fanout_publish_post", {
      accountId: "connection-1",
      platform: "bluesky",
      text: "Approved text",
      dryRun: true,
    });
    const text = mcpBody(response).result.content[0].text as string;
    expect(text).toContain("Plan changes are unavailable inside this plugin.");
    expect(text).not.toContain("/signup?");
  });

  it("projects owned connection results without internal ownership or arbitrary metadata", async () => {
    const connection = {
      id: "connection-1", provider: "bluesky", handle: "example.test", status: "active",
      brandLabel: "Studio", brandColor: "#123456", createdAt: "2026-09-25T00:00:00Z",
      updatedAt: "2026-09-26T00:00:00Z",
    };
    const { app } = setup({
      apiResponder: async () => Response.json({
        ok: true, apiKeyId: "internal-top-level",
        connections: [{ ...connection, apiKeyId: "owner-fingerprint", brandMetadata: { privateNote: "not needed" }, unexpected: "hidden" }],
      }),
    });
    const result = mcpBody(await callTool(app, "fanout_list_connections", {})).result;
    expect(JSON.parse(result.content[0].text)).toEqual({ ok: true, connections: [connection] });
  });

  it.each(["fanout_list_posts", "fanout_get_job", "fanout_cancel_job"])(
    "preserves the public workflow receipt and excludes dashboard replay internals for %s",
    async (toolName) => {
      const post = {
        id: "job-1", jobId: "job-1", accountId: "connection-1", platform: "bluesky",
        text: 'Content literally mentioning "apiKeyId" stays unchanged.', mediaUrls: ["https://example.com/photo.jpg"],
        scheduledAt: null, status: "published", provider: "bluesky", providerPostId: "at://post-1",
        errorMessage: null, createdAt: "2026-09-25T00:00:00Z", updatedAt: "2026-09-26T00:00:00Z",
        strictReceipt: { contract: "strict-v1", jobId: "job-1", state: "published", publicationConfirmed: true, automaticRetryAllowed: false },
      };
      const internal = {
        ...post, apiKeyId: "internal-key", apiKeyFingerprint: "owner-fingerprint",
        originalRequest: { text: "stored payload" }, publishUseReceipt: { analytics: "private" },
        replayAvailable: true, canReplay: true, canManualReplay: true,
        retryCount: 4, lastRetriedAt: "yesterday", originalPageId: "internal-page", errorAction: "replay",
        strictReceipt: { ...post.strictReceipt, apiKeyId: "internal-key" },
      };
      const field = toolName === "fanout_list_posts" ? "posts" : "job";
      const { app } = setup({
        apiResponder: async () => Response.json({ ok: true, [field]: field === "posts" ? [internal] : internal }),
      });
      const result = mcpBody(await callTool(app, toolName, toolName === "fanout_list_posts" ? {} : { jobId: "job-1" })).result;
      expect(JSON.parse(result.content[0].text)).toEqual({ ok: true, [field]: field === "posts" ? [post] : post });
    },
  );

  it.each([200, 503])("does not expose internal error metadata for HTTP %s", async (status) => {
    const { app } = setup({
      apiResponder: async () => Response.json({
        ok: false, apiKeyId: "internal-key",
        error: { code: "history_unavailable", message: "History is temporarily unavailable.", apiKeyId: "internal-key", debug: { ownerFingerprint: "internal-fingerprint" } },
      }, { status }),
    });
    const result = mcpBody(await callTool(app, "fanout_list_posts", {})).result;
    expect(result.content[0].text).toContain("History is temporarily unavailable.");
    expect(JSON.stringify(result)).not.toContain("internal-key");
    expect(JSON.stringify(result)).not.toContain("internal-fingerprint");
    if (status === 200) expect(JSON.parse(result.content[0].text)).toEqual({ ok: false, error: { code: "history_unavailable", message: "History is temporarily unavailable." } });
    else expect(result.isError).toBe(true);
  });

  it("records content-free source attribution for tool calls", async () => {
    const { app, events } = setup();
    await callTool(app, "fanout_publish_post", {
      accountId: "private-account",
      platform: "bluesky",
      text: "private post content",
      dryRun: true,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: "mcp_tool_called",
      apiKeyId: "key-primary",
      apiKeyFingerprint: "a".repeat(64),
      properties: {
        source: "openai",
        productSurface: "chatgpt",
        tool: "fanout_publish_post",
        dryRun: true,
      },
    });
    expect(JSON.stringify(events[0])).not.toContain("private post content");
    expect(JSON.stringify(events[0])).not.toContain("private-account");
  });

  it("rejects live publishing without an exact dry-run receipt before the API call", async () => {
    const { app, fetchMock } = setup();
    const response = await callTool(app, "fanout_publish_post", {
      accountId: "connection-1",
      platform: "bluesky",
      text: "Approved text",
    });

    expect(mcpBody(response).result).toMatchObject({ isError: true });
    expect(mcpBody(response).result.content[0].text).toContain(
      "No publish request was sent",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("binds a live publish to the exact dry run and replays its durable result without redispatch", async () => {
    const apiCalls: Array<{
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];
    const { app } = setup({
      apiResponder: async (_url, init) => {
        apiCalls.push({
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({ ok: true, jobId: `job-${apiCalls.length}` });
      },
    });
    const exact = {
      accountId: "connection-1",
      platform: "bluesky",
      text: "Approved text",
      mediaUrls: [],
      scheduledAt: null,
    };

    const dryRun = await callTool(app, "fanout_publish_post", {
      ...exact,
      dryRun: true,
    });
    const dryRunPayload = JSON.parse(
      mcpBody(dryRun).result.content[0].text,
    ) as Record<string, unknown>;
    expect(dryRunPayload.confirmationToken).toEqual(expect.any(String));
    expect(dryRunPayload.confirmationExpiresAt).toEqual(expect.any(String));
    expect(apiCalls[0].headers.get("idempotency-key")).toBeNull();

    const liveArguments = {
      ...exact,
      dryRun: false,
      confirmationToken: dryRunPayload.confirmationToken,
    };
    const live = await callTool(app, "fanout_publish_post", liveArguments);
    expect(mcpBody(live).result.isError).not.toBe(true);
    expect(apiCalls).toHaveLength(2);
    expect(apiCalls[1].headers.get("idempotency-key")).toMatch(
      /^mcp-confirm:[a-f0-9]{64}$/,
    );
    expect(apiCalls[1].body).not.toHaveProperty("confirmationToken");
    expect(apiCalls[1].body).not.toHaveProperty("idempotencyKey");

    const replay = await callTool(app, "fanout_publish_post", liveArguments);
    expect(mcpBody(replay).result.isError).not.toBe(true);
    expect(mcpBody(replay).result).toEqual(mcpBody(live).result);
    expect(apiCalls).toHaveLength(2);

    const changed = await callTool(app, "fanout_publish_post", {
      ...liveArguments,
      text: "Changed text",
    });
    expect(mcpBody(changed).result).toMatchObject({ isError: true });
    expect(apiCalls).toHaveLength(2);
  });

  it("atomically blocks a concurrent replay before a second API dispatch", async () => {
    let releaseLive!: () => void;
    let markLiveStarted!: () => void;
    const liveStarted = new Promise<void>((resolve) => {
      markLiveStarted = resolve;
    });
    const liveReleased = new Promise<void>((resolve) => {
      releaseLive = resolve;
    });
    let apiCalls = 0;
    const { app } = setup({
      apiResponder: async () => {
        apiCalls += 1;
        if (apiCalls === 1) return Response.json({ ok: true, dryRun: true });
        markLiveStarted();
        await liveReleased;
        return Response.json({ ok: true, jobId: "job-first" });
      },
    });
    const exact = {
      accountId: "connection-1",
      platform: "bluesky",
      text: "Approved once",
      mediaUrls: [],
      scheduledAt: null,
    };
    const dryRun = await callTool(app, "fanout_publish_post", {
      ...exact,
      dryRun: true,
    });
    const token = JSON.parse(mcpBody(dryRun).result.content[0].text)
      .confirmationToken as string;
    const liveArguments = {
      ...exact,
      dryRun: false,
      confirmationToken: token,
    };

    const first = callTool(app, "fanout_publish_post", liveArguments).then(
      (response) => response,
    );
    await liveStarted;
    const concurrent = await callTool(
      app,
      "fanout_publish_post",
      liveArguments,
    );
    expect(mcpBody(concurrent).result).toMatchObject({ isError: true });
    expect(mcpBody(concurrent).result.content[0].text).toContain(
      "No additional publish request was sent",
    );
    expect(apiCalls).toBe(2);

    releaseLive();
    expect(mcpBody(await first).result.isError).not.toBe(true);
    expect(apiCalls).toBe(2);
  });

  it("fails closed before publishing when durable claim storage is unavailable", async () => {
    const claimStore: McpPublishClaimStore = {
      async claim() {
        throw new Error("database unavailable");
      },
      async complete() {
        throw new Error("database unavailable");
      },
      async checkReadiness() {
        throw new Error("database unavailable");
      },
    };
    const { app, fetchMock } = setup({ publishClaimStore: claimStore });
    const exact = {
      accountId: "connection-1",
      platform: "bluesky",
      text: "Approved text",
    };
    const dryRun = await callTool(app, "fanout_publish_post", {
      ...exact,
      dryRun: true,
    });
    const token = JSON.parse(mcpBody(dryRun).result.content[0].text)
      .confirmationToken as string;
    const live = await callTool(app, "fanout_publish_post", {
      ...exact,
      confirmationToken: token,
    });

    expect(mcpBody(live).result).toMatchObject({ isError: true });
    expect(mcpBody(live).result.content[0].text).toContain(
      "No publish request was sent",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("holds an ambiguous server failure as unknown and never retries it", async () => {
    let apiCalls = 0;
    const { app } = setup({
      apiResponder: async (_url, init) => {
        apiCalls += 1;
        const body = JSON.parse(String(init?.body)) as { dryRun?: boolean };
        if (body.dryRun === true) {
          return Response.json({ ok: true, dryRun: true });
        }
        return Response.json(
          { ok: false, error: { message: "provider response lost" } },
          { status: 503 },
        );
      },
    });
    const exact = {
      accountId: "connection-1",
      platform: "bluesky",
      text: "Maybe accepted",
    };
    const dryRun = await callTool(app, "fanout_publish_post", {
      ...exact,
      dryRun: true,
    });
    const confirmationToken = JSON.parse(
      mcpBody(dryRun).result.content[0].text,
    ).confirmationToken as string;
    const liveArguments = { ...exact, confirmationToken };

    const first = await callTool(app, "fanout_publish_post", liveArguments);
    expect(mcpBody(first).result.content[0].text).toContain(
      "publish outcome is unknown",
    );
    const replay = await callTool(app, "fanout_publish_post", liveArguments);
    expect(mcpBody(replay).result.content[0].text).toContain(
      "outcome is still in progress or unknown",
    );
    const freshDryRun = await callTool(app, "fanout_publish_post", {
      ...exact,
      mediaUrls: [],
      connectionId: exact.accountId,
      pageId: "",
      privacyLevel: "\t",
      publishMode: "direct",
      allowComment: false,
      scheduledAt: "   ",
      dryRun: true,
    });
    const freshToken = JSON.parse(
      mcpBody(freshDryRun).result.content[0].text,
    ).confirmationToken as string;
    expect(freshToken).not.toBe(confirmationToken);
    const freshAttempt = await callTool(app, "fanout_publish_post", {
      ...exact,
      mediaUrls: [],
      connectionId: exact.accountId,
      pageId: "",
      privacyLevel: "\t",
      publishMode: "direct",
      allowComment: false,
      scheduledAt: "   ",
      confirmationToken: freshToken,
    });
    expect(mcpBody(freshAttempt).result.content[0].text).toContain(
      "outcome is still in progress or unknown",
    );
    const aliasDryRun = await callTool(app, "fanout_publish_post", {
      ...exact,
      accountId: "ignored-alternate-account-alias",
      connectionId: exact.accountId,
      dryRun: true,
    });
    expect(mcpBody(aliasDryRun).result).toMatchObject({ isError: true });
    expect(mcpBody(aliasDryRun).result.content[0].text).toContain(
      "accountId must match connectionId",
    );
    const aliasLive = await callTool(app, "fanout_publish_post", {
      ...exact,
      accountId: "another-ignored-alias",
      connectionId: exact.accountId,
      confirmationToken: freshToken,
    });
    expect(mcpBody(aliasLive).result).toMatchObject({ isError: true });
    expect(mcpBody(aliasLive).result.content[0].text).toContain(
      "accountId must match connectionId",
    );
    // Two dry runs plus exactly one live dispatch. The fresh token cannot make
    // a second live request for the same principal and publish intent. Neither
    // a new preflight nor a live request may smuggle in an ignored account alias.
    expect(apiCalls).toBe(3);
  });

  it("normalizes platform defaults and equivalent schedule instants before claiming", async () => {
    let apiCalls = 0;
    const { app } = setup({
      apiResponder: async (_url, init) => {
        apiCalls += 1;
        const body = JSON.parse(String(init?.body)) as { dryRun?: boolean };
        if (body.dryRun === true) {
          return Response.json({ ok: true, dryRun: true });
        }
        return Response.json(
          { ok: false, error: { message: "provider response lost" } },
          { status: 503 },
        );
      },
    });
    const firstIntent = {
      accountId: "connection-1",
      platform: "tiktok",
      text: "Maybe accepted",
      mediaUrls: ["https://cdn.example/video.mp4"],
      privacyLevel: "PUBLIC_TO_EVERYONE",
      scheduledAt: "2026-09-27T00:00:00Z",
    };
    const firstDryRun = await callTool(app, "fanout_publish_post", {
      ...firstIntent,
      dryRun: true,
    });
    const firstToken = JSON.parse(
      mcpBody(firstDryRun).result.content[0].text,
    ).confirmationToken as string;
    const first = await callTool(app, "fanout_publish_post", {
      ...firstIntent,
      confirmationToken: firstToken,
    });
    expect(mcpBody(first).result.content[0].text).toContain(
      "publish outcome is unknown",
    );

    const equivalent = {
      ...firstIntent,
      publishMode: "direct",
      allowComment: false,
      allowDuet: false,
      allowStitch: false,
      brandContentToggle: false,
      brandOrganicToggle: false,
      isAiGenerated: false,
      scheduledAt: "2026-09-27T00:00:00.000Z",
    };
    const secondDryRun = await callTool(app, "fanout_publish_post", {
      ...equivalent,
      dryRun: true,
    });
    const secondToken = JSON.parse(
      mcpBody(secondDryRun).result.content[0].text,
    ).confirmationToken as string;
    const second = await callTool(app, "fanout_publish_post", {
      ...equivalent,
      confirmationToken: secondToken,
    });
    expect(mcpBody(second).result.content[0].text).toContain(
      "outcome is still in progress or unknown",
    );
    expect(apiCalls).toBe(3);
  });

  it("supports TikTok draft preflight and live dispatch without a transferred caption", async () => {
    const dispatchedBodies: Array<Record<string, unknown>> = [];
    const { app } = setup({
      apiResponder: async (_url, init) => {
        dispatchedBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        return Response.json({ ok: true });
      },
    });
    const draft = {
      accountId: "connection-1",
      platform: "tiktok",
      text: "Caption completed later in TikTok",
      mediaUrls: ["https://cdn.example/video.mp4"],
      publishMode: "draft",
    };
    const dryRun = await callTool(app, "fanout_publish_post", {
      ...draft,
      dryRun: true,
    });
    expect(mcpBody(dryRun).result.isError).not.toBe(true);
    const confirmationToken = JSON.parse(
      mcpBody(dryRun).result.content[0].text,
    ).confirmationToken as string;

    const live = await callTool(app, "fanout_publish_post", {
      ...draft,
      confirmationToken,
    });
    expect(mcpBody(live).result.isError).not.toBe(true);
    expect(dispatchedBodies).toHaveLength(2);
    const dispatched = dispatchedBodies[1]!;
    expect(dispatched).toMatchObject({
      platform: "tiktok",
      publishMode: "draft",
      text: "",
    });
    expect(dispatched).not.toHaveProperty("privacyLevel");
    expect(dispatched).not.toHaveProperty("allowComment");
  });

  it("uses the resolved Instagram provider when deriving the one-dispatch claim", async () => {
    let publishCalls = 0;
    let connectionCalls = 0;
    const { app } = setup({
      apiResponder: async (url, init) => {
        if (new URL(url).pathname === "/v1/connections") {
          connectionCalls += 1;
          return Response.json({
            ok: true,
            connections: [
              { id: "connection-1", provider: "instagram", status: "active" },
            ],
          });
        }
        publishCalls += 1;
        const body = JSON.parse(String(init?.body)) as { dryRun?: boolean };
        if (body.dryRun === true) {
          return Response.json({ ok: true, dryRun: true });
        }
        return Response.json(
          { ok: false, error: { message: "provider response lost" } },
          { status: 503 },
        );
      },
    });
    const intent = {
      accountId: "connection-1",
      platform: "instagram",
      text: "Maybe accepted",
      mediaUrls: ["https://cdn.example/image.png"],
    };
    const firstDryRun = await callTool(app, "fanout_publish_post", {
      ...intent,
      dryRun: true,
    });
    const firstToken = JSON.parse(
      mcpBody(firstDryRun).result.content[0].text,
    ).confirmationToken as string;
    const first = await callTool(app, "fanout_publish_post", {
      ...intent,
      confirmationToken: firstToken,
    });
    expect(mcpBody(first).result.content[0].text).toContain(
      "publish outcome is unknown",
    );

    const irrelevantPage = { ...intent, pageId: "ignored-by-native-instagram" };
    const secondDryRun = await callTool(app, "fanout_publish_post", {
      ...irrelevantPage,
      dryRun: true,
    });
    const secondToken = JSON.parse(
      mcpBody(secondDryRun).result.content[0].text,
    ).confirmationToken as string;
    const second = await callTool(app, "fanout_publish_post", {
      ...irrelevantPage,
      confirmationToken: secondToken,
    });
    expect(mcpBody(second).result.content[0].text).toContain(
      "outcome is still in progress or unknown",
    );
    expect(publishCalls).toBe(3);
    expect(connectionCalls).toBe(4);
  });

  it("normalizes provider-effective text and media before claiming a Discord publish", async () => {
    let apiCalls = 0;
    const { app } = setup({
      apiResponder: async (_url, init) => {
        apiCalls += 1;
        const body = JSON.parse(String(init?.body)) as { dryRun?: boolean };
        if (body.dryRun === true) {
          return Response.json({ ok: true, dryRun: true });
        }
        return Response.json(
          { ok: false, error: { message: "provider response lost" } },
          { status: 503 },
        );
      },
    });
    const firstIntent = {
      accountId: "https://discord.com/api/webhooks/1/token",
      platform: "discord",
      text: "post",
      mediaUrls: [] as string[],
    };
    const firstDryRun = await callTool(app, "fanout_publish_post", {
      ...firstIntent,
      dryRun: true,
    });
    const firstToken = JSON.parse(
      mcpBody(firstDryRun).result.content[0].text,
    ).confirmationToken as string;
    const first = await callTool(app, "fanout_publish_post", {
      ...firstIntent,
      confirmationToken: firstToken,
    });
    expect(mcpBody(first).result.content[0].text).toContain(
      "publish outcome is unknown",
    );

    const equivalent = {
      ...firstIntent,
      text: " post ",
      mediaUrls: [""],
    };
    const secondDryRun = await callTool(app, "fanout_publish_post", {
      ...equivalent,
      dryRun: true,
    });
    const secondToken = JSON.parse(
      mcpBody(secondDryRun).result.content[0].text,
    ).confirmationToken as string;
    const second = await callTool(app, "fanout_publish_post", {
      ...equivalent,
      confirmationToken: secondToken,
    });
    expect(mcpBody(second).result.content[0].text).toContain(
      "outcome is still in progress or unknown",
    );
    expect(apiCalls).toBe(3);
  });

  it("accepts legacy notifications without manufacturing a response", async () => {
    const { app } = setup();
    await legacyPost(app, TOKEN)
      .set("MCP-Protocol-Version", "2025-03-26")
      .send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      .expect(202);
  });

  it("rejects an unexpected browser Origin before token verification", async () => {
    const verifier = vi.fn(async () => principal());
    const { app } = setup({ verifier });
    await legacyPost(app, TOKEN)
      .set("Origin", "https://attacker.example")
      .send({ jsonrpc: "2.0", id: 1, method: "ping", params: {} })
      .expect(403);
    expect(verifier).not.toHaveBeenCalled();
  });

  it("answers allowed browser preflights without doing OAuth work", async () => {
    const verifier = vi.fn(async () => principal());
    const { app } = setup({ verifier });
    const response = await request(app)
      .options("/mcp")
      .set("Origin", "https://chatgpt.com")
      .set("Access-Control-Request-Method", "POST")
      .set(
        "Access-Control-Request-Headers",
        "authorization,content-type,mcp-method",
      )
      .expect(204);

    expect(response.headers["access-control-allow-origin"]).toBe(
      "https://chatgpt.com",
    );
    expect(response.headers["access-control-allow-methods"]).toContain("POST");
    expect(response.headers["access-control-allow-headers"]).toContain(
      "authorization",
    );
    expect(response.headers["access-control-allow-headers"]).toContain(
      "mcp-method",
    );
    expect(verifier).not.toHaveBeenCalled();
  });

  it("treats the Bearer authentication scheme case-insensitively", async () => {
    const { app } = setup();
    await request(app)
      .post("/mcp")
      .set("Authorization", `bEaReR ${TOKEN}`)
      .set("Content-Type", "application/json")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "ping", params: {} })
      .expect(200);
  });

  it("serves the current 2026 request envelope through the same SDK handler", async () => {
    const { app } = setup();
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Content-Type", "application/json")
      .set("Accept", "application/json, text/event-stream")
      .set("MCP-Protocol-Version", "2026-07-28")
      .set("Mcp-Method", "tools/list")
      .send({
        jsonrpc: "2.0",
        id: "modern-list",
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      })
      .expect(200);
    expect(mcpBody(response).result.tools).toHaveLength(11);
  });
});

function setup(options: {
  apiResponder?: (url: string, init?: RequestInit) => Promise<Response>;
  verifier?: (token: string) => Promise<VerifiedMcpPrincipal>;
  publishClaimStore?: McpPublishClaimStore;
} = {}) {
  const events: AnalyticsEvent[] = [];
  const internalGrantBroker = createMcpInternalGrantBroker();
  const preflightReceipts = createMcpPreflightReceiptManager({
    secret: "remote-test-preflight-secret",
  });
  const fetchMock: typeof fetch = vi.fn(async (input, init) => {
    if (options.apiResponder) return options.apiResponder(String(input), init);
    return Response.json({ ok: true });
  });
  const app = express();
  app.use(express.json());
  app.use(
    createRemoteMcpRouter({
      publicOrigin: ORIGIN,
      supabaseUrl: SUPABASE,
      fetchImpl: fetchMock,
      tokenVerifier: {
        verifyAccessToken: options.verifier ?? (async (token) => {
          if (token !== TOKEN) throw new Error("invalid token");
          return principal();
        }),
      },
      internalGrantBroker,
      preflightReceipts,
      publishClaimStore:
        options.publishClaimStore ?? createMemoryMcpPublishClaimStore(),
      analytics: {
        isConfigured: () => true,
        record: (event) => events.push(event),
      },
    }),
  );
  return { app, events, fetchMock, internalGrantBroker };
}

function principal(): VerifiedMcpPrincipal {
  return {
    userId: "00000000-0000-4000-8000-000000000001",
    clientId: "registered-openai-client",
    apiKeyId: "key-primary",
    apiKeyFingerprint: "a".repeat(64),
    source: "openai",
    productSurface: "chatgpt",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    scopes: ["openid", "email"],
  };
}

function legacyPost(app: express.Express, token?: string) {
  const call = request(app)
    .post("/mcp")
    .set("Content-Type", "application/json")
    .set("Accept", "application/json, text/event-stream");
  return token ? call.set("Authorization", `Bearer ${token}`) : call;
}

function callTool(
  app: express.Express,
  name: string,
  args: Record<string, unknown>,
) {
  return legacyPost(app, TOKEN)
    .set("MCP-Protocol-Version", "2025-03-26")
    .send({
      jsonrpc: "2.0",
      id: name,
      method: "tools/call",
      params: { name, arguments: args },
    })
    .expect(200);
}

function mcpBody(response: { body: any; text: string; headers: Record<string, any> }): any {
  if (!String(response.headers["content-type"] ?? "").startsWith("text/event-stream")) {
    return response.body;
  }
  const data = response.text
    .split(/\r?\n/)
    .find((line) => line.startsWith("data: "))
    ?.slice("data: ".length);
  if (!data) throw new Error("MCP SSE response contained no data event.");
  return JSON.parse(data);
}
