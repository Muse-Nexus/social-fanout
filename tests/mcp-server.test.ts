import { describe, expect, it, vi } from "vitest";
import {
  canonicalMcpPublishArguments,
  handleMcpRequest,
  FANOUT_MCP_TOOLS,
} from "../src/mcp/server.js";
import {
  createSocialFanoutClient,
  type SocialFanoutClient,
} from "../src/mcp/fanout-client.js";

describe("Social Fanout MCP server", () => {
  it("advertises focused Social Fanout tools", async () => {
    const response = await handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      createClient(),
    );

    expect(response).toMatchObject({ jsonrpc: "2.0", id: 1 });
    expect(response?.result).toEqual({ tools: FANOUT_MCP_TOOLS.filter(t=>t.name!=='fanout_publish_with_first_comment') });
    expect(FANOUT_MCP_TOOLS.map((tool) => tool.name)).toEqual([
      "fanout_first_comment_capability", "fanout_first_comment_status", "fanout_publish_with_first_comment",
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
  });

  it("initializes with tool capabilities", async () => {
    const response = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      },
      createClient(),
    );

    expect(response?.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "socialfanout-mcp" },
    });
  });

  it("reads connection capabilities without invoking publish or OAuth", async () => {
    const client = createClient();
    const response = await handleMcpRequest({
      jsonrpc: "2.0", id: "capabilities", method: "tools/call",
      params: { name: "fanout_publishing_capabilities", arguments: {} },
    }, client);
    expect(client.publishingCapabilities).toHaveBeenCalledOnce();
    expect(client.publishPost).not.toHaveBeenCalled();
    expect(client.startOAuth).not.toHaveBeenCalled();
    expect(response?.result).toMatchObject({ content: [{ type: "text" }] });
  });

  it("calls publish through the client", async () => {
    const client = createClient();
    const response = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "fanout_publish_post",
          arguments: {
            accountId: "conn_1",
            connectionId: "conn_1",
            platform: "youtube",
            text: "Post from MCP",
            privacyLevel: "public",
          },
        },
      },
      client,
    );

    expect(client.publishPost).toHaveBeenCalledWith({
      accountId: "conn_1",
      connectionId: "conn_1",
      platform: "youtube",
      text: "Post from MCP",
      privacyLevel: "public",
    });
    expect(response?.result).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, providerPostId: "post_1" }, null, 2),
        },
      ],
    });
  });

  it("forwards a Pinterest Pin title and destination link", async () => {
    const client = createClient();
    await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: "pin",
        method: "tools/call",
        params: {
          name: "fanout_publish_post",
          arguments: {
            accountId: "conn_pin",
            platform: "pinterest",
            text: "Pin description",
            mediaUrls: ["https://example.com/pin.png"],
            pageId: "board_1",
            subject: "A concise Pin title",
            link: "  https://socialfanout.com/  ",
          },
        },
      },
      client,
    );

    expect(client.publishPost).toHaveBeenCalledWith({
      accountId: "conn_pin",
      platform: "pinterest",
      text: "Pin description",
      mediaUrls: ["https://example.com/pin.png"],
      pageId: "board_1",
      subject: "A concise Pin title",
      link: "https://socialfanout.com/",
    });
  });

  it("binds the Pin title and link into the hosted confirmation shape", () => {
    const base = {
      accountId: "conn_pin",
      platform: "pinterest",
      text: "Pin description",
      mediaUrls: ["https://example.com/pin.png"],
      pageId: "board_1",
    };
    const titled = canonicalMcpPublishArguments({
      ...base,
      subject: "Title",
      link: "https://socialfanout.com/",
    });
    expect(titled).toMatchObject({
      subject: "Title",
      link: "https://socialfanout.com/",
    });
    expect(canonicalMcpPublishArguments({ ...base, subject: "Other" })).not.toEqual(titled);
    expect(canonicalMcpPublishArguments({ ...base, subject: "Title" })).not.toEqual(titled);
  });

  it("advertises dryRun as an optional explicit boolean without changing the default", () => {
    const tool = FANOUT_MCP_TOOLS.find(
      ({ name }) => name === "fanout_publish_post",
    );
    expect(tool?.inputSchema.properties).toMatchObject({
      dryRun: { type: "boolean" },
    });
    expect(tool?.inputSchema.required).not.toContain("dryRun");
    expect(tool?.description).toContain("Always call with dryRun=true first");
    expect(tool?.description).toMatch(
      /only after the user approves the exact content, destination and schedule/,
    );
    expect(
      (tool?.inputSchema.properties as Record<string, { description: string }>)
        .dryRun.description,
    ).toMatch(/^Send true first\b.*Omitted or false publishes live/);
  });

  it("annotates every tool so clients can ask before destructive calls", () => {
    const hintsByTool = Object.fromEntries(
      FANOUT_MCP_TOOLS.map(({ name, title, annotations }) => {
        expect(title, name).not.toBe("");
        expect(annotations.title, name).toBe(title);
        const { title: _title, ...hints } = annotations;
        return [name, hints];
      }),
    );
    const readOnly = { readOnlyHint: true, openWorldHint: false };
    expect(hintsByTool).toEqual({
      fanout_first_comment_capability:readOnly,
      fanout_first_comment_status:readOnly,
      fanout_publish_with_first_comment:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true},
      fanout_health: readOnly,
      fanout_list_providers: readOnly,
      fanout_list_connections: readOnly,
      fanout_publishing_capabilities: readOnly,
      fanout_list_posts: readOnly,
      fanout_get_job: readOnly,
      fanout_cancel_job: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      fanout_start_oauth: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      fanout_publish_post: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    });
  });

  it.each([true, false])(
    "passes explicit dryRun=%s from MCP through to the REST request",
    async (dryRun) => {
      let requestBody: unknown;
      const client = createSocialFanoutClient({
        baseUrl: "https://socialfanout.example",
        apiKey: "test-key",
        fetchImpl: async (url, init = {}) => {
          expect(String(url)).toBe("https://socialfanout.example/v1/publish");
          expect(init.method).toBe("POST");
          requestBody = JSON.parse(String(init.body));
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: "dry-run",
          method: "tools/call",
          params: {
            name: "fanout_publish_post",
            arguments: {
              accountId: "conn_1",
              platform: "bluesky",
              text: "MCP contract test",
              dryRun,
            },
          },
        },
        client,
      );

      expect(requestBody).toEqual({
        accountId: "conn_1",
        platform: "bluesky",
        text: "MCP contract test",
        dryRun,
        mediaUrls: [],
        scheduledAt: null,
      });
    },
  );

  it.each(["true", "false", 1, null])(
    "rejects invalid dryRun=%s rather than falling through to a live publish",
    async (dryRun) => {
      const client = createClient();
      const response = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: "invalid-dry-run",
          method: "tools/call",
          params: {
            name: "fanout_publish_post",
            arguments: {
              accountId: "conn_1",
              platform: "bluesky",
              text: "MCP contract test",
              dryRun,
            },
          },
        },
        client,
      );

      expect(client.publishPost).not.toHaveBeenCalled();
      expect(response?.result).toEqual({
        isError: true,
        content: [{ type: "text", text: "dryRun must be a boolean." }],
      });
    },
  );

  it.each([
    ["fanout_publish_post", [{ platform: "bluesky", accountId: "conn_2" }]],
    ["fanout_publish_post", []],
    ["fanout_publish_post", null],
    ["postfizz_publish_post", ["bluesky", "threads"]],
  ])(
    "%s rejects a REST-style targets=%j instead of publishing to accountId alone",
    async (name, targets) => {
      const client = createClient();
      const response = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: "targets",
          method: "tools/call",
          params: {
            name,
            arguments: {
              accountId: "conn_1",
              platform: "bluesky",
              text: "MCP contract test",
              dryRun: true,
              targets,
            },
          },
        },
        client,
      );

      expect(client.publishPost).not.toHaveBeenCalled();
      expect(response?.result).toMatchObject({ isError: true });
      const message = (response?.result as { content: { text: string }[] })
        .content[0].text;
      expect(message).toMatch(/^targets is not supported\b/);
      expect(message).toContain("one connected destination per call");
      expect(message).toContain("REST API's targets array");
    },
  );

  it("does not advertise a targets argument on the publish tool", () => {
    const tool = FANOUT_MCP_TOOLS.find(
      ({ name }) => name === "fanout_publish_post",
    );
    expect(tool?.inputSchema.properties).not.toHaveProperty("targets");
    expect(tool?.inputSchema.additionalProperties).toBe(false);
  });

  it("calls post-history review through the client", async () => {
    const client = createClient();
    const response = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: "posts",
        method: "tools/call",
        params: {
          name: "fanout_list_posts",
          arguments: { limit: 75 },
        },
      },
      client,
    );

    expect(client.listPosts).toHaveBeenCalledWith(75);
    expect(response?.result).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, posts: [] }, null, 2),
        },
      ],
    });
  });

  it("rejects invalid post-history limits", async () => {
    const client = createClient();
    const response = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: "posts-invalid",
        method: "tools/call",
        params: {
          name: "fanout_list_posts",
          arguments: { limit: 201 },
        },
      },
      client,
    );

    expect(client.listPosts).not.toHaveBeenCalled();
    expect(response?.result).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "limit must be an integer between 1 and 200.",
        },
      ],
    });
  });

  it("reads and cancels a durable job through the client", async () => {
    const client = createClient();
    const getResponse = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: "get-job",
        method: "tools/call",
        params: {
          name: "fanout_get_job",
          arguments: { jobId: "job_1" },
        },
      },
      client,
    );
    const cancelResponse = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: "cancel-job",
        method: "tools/call",
        params: {
          name: "fanout_cancel_job",
          arguments: { jobId: "job_1" },
        },
      },
      client,
    );

    expect(client.getJob).toHaveBeenCalledWith("job_1");
    expect(client.cancelJob).toHaveBeenCalledWith("job_1");
    expect(getResponse?.result).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { ok: true, job: { id: "job_1", status: "scheduled" } },
            null,
            2,
          ),
        },
      ],
    });
    expect(cancelResponse?.result).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { ok: true, job: { id: "job_1", status: "canceled" } },
            null,
            2,
          ),
        },
      ],
    });
  });

  it("returns tool errors as MCP tool results", async () => {
    const response = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "fanout_publish_post",
          arguments: { platform: "youtube" },
        },
      },
      createClient(),
    );

    expect(response?.result).toEqual({
      isError: true,
      content: [{ type: "text", text: "accountId is required." }],
    });
  });

  it.each([
    [
      "with an upgrade link",
      { upgrade_url: "https://socialfanout.com/signup?plan=builder&promo=RIDEORDIE&ref=g1-402" },
      "Free includes 2 platform types per month. Upgrade to publish to tiktok this month. Upgrade: https://socialfanout.com/signup?plan=builder&promo=RIDEORDIE&ref=g1-402",
    ],
    [
      "without an upgrade link",
      {},
      "Free includes 2 platform types per month. Upgrade to publish to tiktok this month.",
    ],
  ])("surfaces a 402 plan-limit rejection %s in the tool error text", async (_name, extra, text) => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          ok: false,
          error: {
            code: "plan_limit_exceeded",
            message: "Free includes 2 platform types per month. Upgrade to publish to tiktok this month.",
          },
          ...extra,
          entitlements: { plan: "free", monthlyPublishLimit: 100, platformTypeLimit: 2 },
        },
        { status: 402 },
      ),
    );
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.test",
      apiKey: "synthetic-mcp-fixture",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const response = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: "limit",
        method: "tools/call",
        params: {
          name: "fanout_publish_post",
          arguments: { accountId: "conn_1", platform: "tiktok", text: "Over the limit" },
        },
      },
      client,
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(response?.result).toEqual({
      isError: true,
      content: [{ type: "text", text }],
    });
  });

  it("surfaces an upgrade link nested in the error object", async () => {
    const upgradeUrl = "https://socialfanout.com/signup?plan=builder&promo=RIDEORDIE&ref=g1-402";
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          ok: false,
          error: {
            code: "plan_limit_exceeded",
            message: "Your 7-day trial includes 300 posts. Upgrade to keep publishing.",
            upgrade_url: upgradeUrl,
          },
        },
        { status: 402 },
      ),
    );
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.test",
      apiKey: "synthetic-mcp-fixture",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const response = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: "nested-limit",
        method: "tools/call",
        params: {
          name: "fanout_publish_post",
          arguments: { accountId: "conn_1", platform: "bluesky", text: "Over the trial cap" },
        },
      },
      client,
    );

    expect(response?.result).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: `Your 7-day trial includes 300 posts. Upgrade to keep publishing. Upgrade: ${upgradeUrl}`,
        },
      ],
    });
  });

  it("still routes legacy postfizz_* tool names", async () => {
    const client = createClient();
    await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "postfizz_publish_post",
          arguments: {
            accountId: "conn_1",
            platform: "youtube",
            text: "legacy name still works",
          },
        },
      },
      client,
    );
    expect(client.publishPost).toHaveBeenCalled();
  });
});

function createClient(): SocialFanoutClient {
  return {
    firstCommentCapability:vi.fn(async()=>({available:false})),
    publishWithFirstComment:vi.fn(async()=>({ok:true})),
    firstCommentStatus:vi.fn(async()=>({ok:false})),
    health: vi.fn(async () => ({ ok: true })),
    listProviders: vi.fn(async () => ({ ok: true, providers: [] })),
    listConnections: vi.fn(async () => ({ ok: true, connections: [] })),
    publishingCapabilities: vi.fn(async () => ({ ok: true, contract: "publishing-capabilities-v1", connections: [] })),
    listPosts: vi.fn(async () => ({ ok: true, posts: [] })),
    getJob: vi.fn(async () => ({
      ok: true,
      job: { id: "job_1", status: "scheduled" },
    })),
    cancelJob: vi.fn(async () => ({
      ok: true,
      job: { id: "job_1", status: "canceled" },
    })),
    startOAuth: vi.fn(async () => ({
      ok: true,
      authorizationUrl: "https://provider.example/oauth",
    })),
    publishPost: vi.fn(async () => ({ ok: true, providerPostId: "post_1" })),
  };
}
