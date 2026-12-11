import { describe, it, expect, vi } from "vitest";
import { createAnthropicClient } from "../src/lib/anthropic.js";

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const SUCCESS = {
  content: [{ type: "text", text: "hello" }],
  model: "claude-haiku-4-5-20251001",
  stop_reason: "end_turn",
  usage: { input_tokens: 42, output_tokens: 7 },
};

const REQUEST = {
  system: "s",
  messages: [{ role: "user" as const, content: "hi" }],
};

const TOOL_USE = {
  content: [
    { type: "text", text: "Let me check." },
    { type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "x" } },
  ],
  model: "claude-haiku-4-5-20251001",
  stop_reason: "tool_use",
  usage: { input_tokens: 10, output_tokens: 5 },
};

const FINAL = {
  content: [{ type: "text", text: "Pro is $49." }],
  model: "claude-haiku-4-5-20251001",
  stop_reason: "end_turn",
  usage: { input_tokens: 20, output_tokens: 8 },
};

const TOOL = {
  name: "lookup",
  description: "Look something up.",
  inputSchema: { type: "object", properties: {} } as Record<string, unknown>,
};

describe("anthropic client", () => {
  it("returns text + usage on success", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, SUCCESS));
    const client = createAnthropicClient({ apiKey: "k", fetchImpl });
    const result = await client.complete(REQUEST);
    expect(result.text).toBe("hello");
    expect(result.usage).toEqual({ inputTokens: 42, outputTokens: 7 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("falls back to the default model when the configured model is 404 not-found", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse(404, {
            type: "error",
            error: {
              type: "not_found_error",
              message: "model: claude-haiku-4-20250514",
            },
          })
        : jsonResponse(200, SUCCESS);
    });
    const client = createAnthropicClient({
      apiKey: "k",
      model: "claude-haiku-4-20250514",
      fetchImpl,
    });
    const result = await client.complete(REQUEST);
    expect(result.text).toBe("hello");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not loop on a 404 when already using the default model", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(404, {
        type: "error",
        error: {
          type: "not_found_error",
          message: "model: claude-haiku-4-5-20251001",
        },
      }),
    );
    const client = createAnthropicClient({ apiKey: "k", fetchImpl });
    await expect(client.complete(REQUEST)).rejects.toThrow(/404/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries a transient 529 then succeeds", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse(529, { error: "overloaded" })
        : jsonResponse(200, SUCCESS);
    });
    const client = createAnthropicClient({ apiKey: "k", fetchImpl, maxRetries: 2 });
    const result = await client.complete(REQUEST);
    expect(result.text).toBe("hello");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry a non-retryable 400", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(400, { error: "bad" }));
    const client = createAnthropicClient({ apiKey: "k", fetchImpl, maxRetries: 2 });
    await expect(client.complete(REQUEST)).rejects.toThrow(/400/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("gives up after maxRetries on a persistent 500", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(500, { error: "server" }));
    const client = createAnthropicClient({ apiKey: "k", fetchImpl, maxRetries: 1 });
    await expect(client.complete(REQUEST)).rejects.toThrow(/500/);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // initial + 1 retry
  });

  it("runs a tool call and feeds the result back to the model", async () => {
    const bodies: unknown[] = [];
    let calls = 0;
    const fetchImpl = vi.fn(async (_url: unknown, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      calls += 1;
      return calls === 1
        ? jsonResponse(200, TOOL_USE)
        : jsonResponse(200, FINAL);
    });
    const run = vi.fn(async () => "Pro plan is $49/mo");
    const client = createAnthropicClient({
      apiKey: "k",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await client.complete({ ...REQUEST, tools: [{ ...TOOL, run }] });

    expect(run).toHaveBeenCalledOnce();
    expect(result.text).toBe("Pro is $49.");
    // usage is summed across both round-trips
    expect(result.usage).toEqual({ inputTokens: 30, outputTokens: 13 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // first request advertised the tool
    const first = bodies[0] as { tools: Array<{ name: string }> };
    expect(first.tools[0].name).toBe("lookup");

    // second request carried the tool_result with the matching id
    const second = bodies[1] as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    const lastTurn = second.messages[second.messages.length - 1];
    expect(lastTurn.role).toBe("user");
    expect(lastTurn.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: "Pro plan is $49/mo",
    });
  });

  it("stops after maxToolIterations if the model keeps calling tools", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, TOOL_USE));
    const run = vi.fn(async () => "result");
    const client = createAnthropicClient({
      apiKey: "k",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await client.complete({
      ...REQUEST,
      tools: [{ ...TOOL, run }],
      maxToolIterations: 2,
    });

    // iterations 0,1,2 → 3 API calls, then it stops instead of looping forever
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
