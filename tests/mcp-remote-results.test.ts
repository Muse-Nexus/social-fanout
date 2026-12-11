import { describe, expect, it } from "vitest";
import { createSocialFanoutClient } from "../src/mcp/fanout-client.js";
import { minimizeHostedToolResult } from "../src/mcp/remote-results.js";
import { callFanoutMcpTool } from "../src/mcp/server.js";

describe("hosted MCP row response projection", () => {
  it("projects structured error/results too, without mutating REST or stdio data", async () => {
    const payload = { ok: true, connections: [{ id: "public-connection", apiKeyId: "internal-owner", provider: "bluesky", handle: "example.test", brandMetadata: { note: "private" } }] };
    const client = createSocialFanoutClient({
      baseUrl: "https://socialfanout.example", apiKey: "test-key",
      fetchImpl: async () => Response.json(payload),
    });
    expect(await client.listConnections()).toEqual(payload);
    const stdio = await callFanoutMcpTool("fanout_list_connections", {}, client);
    expect(JSON.parse((stdio.content[0] as { text: string }).text)).toEqual(payload);
    const hosted = minimizeHostedToolResult("fanout_list_connections", { ...stdio, structuredContent: payload });
    expect(hosted.structuredContent).toEqual({ ok: true, connections: [{ id: "public-connection", provider: "bluesky", handle: "example.test" }] });
    expect(JSON.parse((hosted.content[0] as { text: string }).text)).toEqual(hosted.structuredContent);
    expect(JSON.parse((stdio.content[0] as { text: string }).text)).toEqual(payload);
  });

  it("does not copy nested internal data disguised as a scalar public field", () => {
    const result = minimizeHostedToolResult("fanout_get_job", {
      content: [], structuredContent: { ok: false, job: { id: "job-1", text: { apiKeyId: "internal-owner" } }, error: { code: "bad_job", message: "Unavailable", debug: "private" } },
    });
    expect(result.structuredContent).toEqual({ ok: false, job: { id: "job-1" }, error: { code: "bad_job", message: "Unavailable" } });
  });
});
