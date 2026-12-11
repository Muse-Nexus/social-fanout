import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createSocialFanoutClient } from "../src/mcp/fanout-client.js";
import {
  canonicalMcpPublishArguments,
  FANOUT_MCP_TOOLS,
  handleMcpRequest,
} from "../src/mcp/server.js";

const command = {
  accountId: "conn_synthetic",
  platform: "bluesky",
  text: "Exact approved synthetic command",
};
const requestKey = "command-once:synthetic-1";
const body = { ...command, mediaUrls: [], scheduledAt: null };

function fixture(responder?: typeof fetch) {
  const fetchImpl = vi.fn<typeof fetch>(responder ?? (async () =>
    Response.json({ ok: true, jobId: "job_synthetic", status: "queued" })));
  // Reconstructing a client models a reconnect: no process-local key cache is
  // available to rescue an accidentally regenerated command identifier.
  const client = () => createSocialFanoutClient({
    baseUrl: "https://synthetic.invalid",
    apiKey: "synthetic-key",
    fetchImpl,
  });
  const call = (args: Record<string, unknown>, id: string | number = "rpc-1", name = "fanout_publish_post") =>
    handleMcpRequest({ jsonrpc: "2.0", id, method: "tools/call", params: {
      name, arguments: args,
    } }, client());
  const sent = () => fetchImpl.mock.calls.map(([url, init]) => ({
    url: String(url),
    method: init?.method,
    key: new Headers(init?.headers).get("Idempotency-Key"),
    body: JSON.parse(String(init?.body)),
  }));
  return { call, fetchImpl, sent };
}

describe("local ordinary MCP command keys through the actual parser and HTTP client", () => {
  it("advertises an optional validated key without changing write annotations or adding tools", () => {
    const tool = FANOUT_MCP_TOOLS.find((tool) => tool.name === "fanout_publish_post")!;
    const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(properties.requestKey).toMatchObject({ type: "string", minLength: 1, maxLength: 200 });
    expect(new RegExp(String(properties.requestKey.pattern)).test(requestKey)).toBe(true);
    expect(new RegExp(String(properties.requestKey.pattern)).test("strict-v1:reserved")).toBe(false);
    expect(tool.inputSchema.required).toEqual(["accountId", "platform", "text"]);
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(FANOUT_MCP_TOOLS).toHaveLength(12);
    expect(tool.description).toContain("never replace it after uncertainty");
    expect(tool.description).toContain("not an exactly-once guarantee");
  });

  it("keeps the exact caller key across reconnects and changing RPC IDs, only in the HTTP header", async () => {
    const s = fixture();
    for (const id of [1, "reconnected-rpc-2", "unrelated-json-rpc-id"]) {
      const result = await s.call({ ...command, requestKey }, id);
      expect(result?.result).not.toHaveProperty("isError", true);
    }
    expect(s.sent()).toEqual(Array.from({ length: 3 }, () => ({
      url: "https://synthetic.invalid/v1/publish", method: "POST", key: requestKey, body,
    })));
    expect(s.sent().every((request) => !Object.hasOwn(request.body, "requestKey") && !Object.hasOwn(request.body, "idempotencyKey"))).toBe(true);
  });

  it("preserves the canonical and legacy tool-name aliases without using their RPC IDs as keys", async () => {
    const s = fixture();
    await s.call({ ...command, requestKey }, 1, "postfizz_publish_post");
    await s.call({ ...command, requestKey }, 1);
    expect(s.sent().map((request) => request.key)).toEqual([requestKey, requestKey]);
  });

  it("keeps legacy omitted keys headerless and preserves the identical REST body", async () => {
    const s = fixture();
    await s.call(command);
    await s.call({ ...command, requestKey });
    await s.call(command, "after-reconnect");
    expect(s.sent().map((request) => request.key)).toEqual([null, requestKey, null]);
    expect(s.sent().map((request) => request.body)).toEqual([body, body, body]);
  });

  it.each([
    undefined, null, true, 12, {}, [], "", " ", "with space", " padded",
    "padded ", "\t", "trailing\n", "trailing\r", "line\nbreak", "line\rbreak", "inject\r\nx-header:value",
    "null\0byte", "control\x1f", "delete\x7f", "non-ascii-é", "emoji-😺",
    "x".repeat(201), "strict-v1:reserved",
  ])("rejects an explicitly invalid key before any HTTP, case %#", async (invalid) => {
    const s = fixture();
    const result = await s.call({ ...command, requestKey: invalid });
    expect(result?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain("requestKey must be 1-200");
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["!", "x".repeat(200), "stable~key:with-safe/punctuation?=1&x=2"])("accepts and preserves a valid boundary key %s", async (valid) => {
    const s = fixture();
    await s.call({ ...command, requestKey: valid });
    expect(s.sent()[0].key).toBe(valid);
  });

  it.each(["network", "server", "timeout"])("does not retry or replace a key after an uncertain %s response", async (failure) => {
    let attempts = 0;
    const s = fixture(async () => {
      attempts++;
      if (attempts > 1) return Response.json({ ok: true, jobId: "original_job" });
      if (failure === "network") throw new Error("Synthetic connection lost");
      return Response.json({ ok: false, error: { message: "Synthetic uncertain outcome" } }, { status: failure === "server" ? 503 : 408 });
    });
    const uncertain = await s.call({ ...command, requestKey });
    expect(uncertain?.result).toMatchObject({ isError: true });
    expect(s.fetchImpl).toHaveBeenCalledTimes(1);
    // A caller-led retry retains the original arguments. This mock only tests
    // propagation, not provider deduplication or permission to retry blindly.
    const retry = await s.call({ ...command, requestKey }, "reconnect-rpc");
    expect(retry?.result).not.toHaveProperty("isError", true);
    expect(s.sent().map((request) => request.key)).toEqual([requestKey, requestKey]);
    expect(s.sent().map((request) => request.body)).toEqual([body, body]);
  });

  it("uses caller-chosen distinct validation/live keys without silently deriving or rewriting them", async () => {
    const s = fixture();
    await s.call({ ...command, dryRun: true, requestKey: "validation-only" });
    await s.call({ ...command, dryRun: false, requestKey });
    expect(s.sent().map((request) => ({ key: request.key, body: request.body }))).toEqual([
      { key: "validation-only", body: { ...body, dryRun: true } },
      { key: requestKey, body: { ...body, dryRun: false } },
    ]);
  });

  it.each([
    { text: "A changed command" },
    { accountId: "different_destination" },
    { mediaUrls: ["https://example.invalid/image.png"] },
    { scheduledAt: "2027-01-01T12:00:00Z" },
    { dryRun: true },
  ])("surfaces backend conflicts for changed semantics without manufacturing success or a replacement key %#", async (change) => {
    let firstBody: string | undefined;
    const s = fixture(async (_url, init) => {
      const actual = String(init?.body);
      if (firstBody !== undefined && actual !== firstBody) {
        return Response.json({ ok: false, error: { code: "synthetic_command_conflict", message: "Synthetic backend rejected changed command" } }, { status: 409 });
      }
      firstBody = actual;
      return Response.json({ ok: true, jobId: "original_job" });
    });
    await s.call({ ...command, requestKey });
    const changed = await s.call({ ...command, ...change, requestKey });
    expect(changed?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(changed)).toContain("Synthetic backend rejected changed command");
    expect(s.fetchImpl).toHaveBeenCalledTimes(2);
    expect(s.sent()[1]).toMatchObject({ key: requestKey, body: change });
    // Full-body conflict checking is backend-dependent; this transport does
    // not pretend that the legacy response cache supplies this guarantee.
  });

  it("does not collapse a genuinely new authorized command with identical content into a content hash", async () => {
    const s = fixture();
    await s.call({ ...command, requestKey });
    await s.call({ ...command, requestKey: "new-approved-command" });
    expect(s.sent().map((request) => request.key)).toEqual([requestKey, "new-approved-command"]);
    expect(s.sent().map((request) => request.body)).toEqual([body, body]);
  });

  it("does not let local retry metadata change a hosted provider-effective canonical shape", () => {
    expect(canonicalMcpPublishArguments({ ...command, requestKey })).toEqual(canonicalMcpPublishArguments(command));
    expect(canonicalMcpPublishArguments({ ...command, requestKey: "different-local-key" })).toEqual(canonicalMcpPublishArguments(command));
    expect(canonicalMcpPublishArguments({ ...command, requestKey, text: "Different intent" })).not.toEqual(canonicalMcpPublishArguments(command));
  });

  it("continues to refuse an ordinary automatic-comment payload instead of silently dropping it", async () => {
    const s = fixture();
    const result = await s.call({ ...command, requestKey, firstComment: { text: "Do not drop me" } });
    expect(result?.result).toMatchObject({ isError: true });
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it("retains the key through actual stdio JSON lines and separate source-runner processes", () => {
    const temporary = mkdtempSync(join(tmpdir(), "fanout-stdio-command-key-"));
    const stub = join(temporary, "offline-fetch.mjs");
    writeFileSync(stub, `globalThis.fetch = async (url, init = {}) => {
      if (String(url) !== "https://synthetic.invalid/v1/publish" || init.method !== "POST") throw Error("Unexpected synthetic request");
      return Response.json({ ok: true, observedKey: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
    };`);
    try {
      for (const id of ["first-process", "reconnected-process"]) {
        const result = spawnSync(process.execPath, [
          "--import", stub, "--import", import.meta.resolve("tsx"),
          fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url)),
        ], {
          env: { FANOUT_API_KEY: "synthetic-key", FANOUT_API_BASE_URL: "https://synthetic.invalid" },
          encoding: "utf8", timeout: 5_000,
          input: `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: {
            name: "fanout_publish_post", arguments: { ...command, requestKey },
          } })}\n`,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stderr).toBe("");
        const reply = JSON.parse(result.stdout);
        expect(reply.id).toBe(id);
        expect(JSON.parse(reply.result.content[0].text)).toEqual({ ok: true, observedKey: requestKey, body });
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});
