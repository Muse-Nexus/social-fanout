import { describe, expect, it, vi } from "vitest";
import { createDiscordProvider } from "../../src/providers/discord.js";

function makeFetch(
  responses: Array<{ ok: boolean; status: number; body: unknown }>,
): typeof fetch {
  let i = 0;
  return vi.fn(async () => {
    const r = responses[i++];
    if (!r) throw new Error("unexpected fetch call");
    return {
      ok: r.ok,
      status: r.status,
      json: async () => r.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("Discord webhook publish", () => {
  it("posts text content to a webhook URL passed via accountId", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "msg-123" } },
    ]);
    const provider = createDiscordProvider({ fetchImpl });

    const result = await provider.publishPost({
      accountId:
        "https://discord.com/api/webhooks/123456789/abcdef-token-xyz",
      platform: "discord",
      text: "hello discord",
    });

    expect(result).toEqual({
      ok: true,
      provider: "discord",
      providerPostId: "msg-123",
      status: "published",
    });

    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls;
    expect(calls.length).toBe(1);
    expect(String(calls[0][0])).toContain(
      "discord.com/api/webhooks/123456789/abcdef-token-xyz",
    );
    expect(String(calls[0][0])).toContain("wait=true");
    const body = JSON.parse(String(calls[0][1].body));
    expect(body.content).toBe("hello discord");
  });

  it("attaches mediaUrls as image embeds", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "msg-456" } },
    ]);
    const provider = createDiscordProvider({ fetchImpl });

    await provider.publishPost({
      accountId:
        "https://discord.com/api/webhooks/9/tok",
      platform: "discord",
      text: "look",
      mediaUrls: ["https://cdn.example.com/a.png", "https://cdn.example.com/b.png"],
    });

    const calls = (fetchImpl as unknown as { mock: { calls: any[][] } }).mock.calls;
    const body = JSON.parse(String(calls[0][1].body));
    expect(body.embeds).toHaveLength(2);
    expect(body.embeds[0].image.url).toBe("https://cdn.example.com/a.png");
  });

  it("resolves webhook URL from connectionId via resolveWebhookUrl", async () => {
    const fetchImpl = makeFetch([
      { ok: true, status: 200, body: { id: "msg-789" } },
    ]);
    const provider = createDiscordProvider({
      fetchImpl,
      resolveWebhookUrl: async (id) => {
        if (id === "conn-xyz") {
          return "https://discord.com/api/webhooks/55/tkn";
        }
        return undefined;
      },
    });

    const result = await provider.publishPost({
      accountId: "discord-acct",
      platform: "discord",
      text: "from connection",
      connectionId: "conn-xyz",
    });

    expect(result.providerPostId).toBe("msg-789");
  });

  it("throws when webhook URL is missing", async () => {
    const provider = createDiscordProvider({
      fetchImpl: makeFetch([]),
    });

    await expect(
      provider.publishPost({
        accountId: "not-a-url",
        platform: "discord",
        text: "no webhook",
      }),
    ).rejects.toThrow(/webhook URL/i);
  });

  it("rejects malformed webhook URLs", async () => {
    const provider = createDiscordProvider({
      fetchImpl: makeFetch([]),
    });

    await expect(
      provider.publishPost({
        accountId: "https://example.com/webhooks/123/abc",
        platform: "discord",
        text: "bad url",
      }),
    ).rejects.toThrow(/discord\.com/i);
  });

  it("throws when neither text nor media provided", async () => {
    const provider = createDiscordProvider({
      fetchImpl: makeFetch([]),
    });

    await expect(
      provider.publishPost({
        accountId: "https://discord.com/api/webhooks/1/t",
        platform: "discord",
        text: "",
      }),
    ).rejects.toThrow(/text or at least one mediaUrl/);
  });

  it("surfaces Discord error response body", async () => {
    const fetchImpl = makeFetch([
      {
        ok: false,
        status: 401,
        body: { message: "Invalid Webhook Token", code: 50027 },
      },
    ]);
    const provider = createDiscordProvider({ fetchImpl });

    await expect(
      provider.publishPost({
        accountId: "https://discord.com/api/webhooks/1/t",
        platform: "discord",
        text: "hi",
      }),
    ).rejects.toThrow(/401.*Invalid Webhook Token/);
  });
});
