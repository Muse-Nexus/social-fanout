import { describe, expect, it, vi } from "vitest";
import { createMetaProvider } from "../src/providers/meta.js";
import { createRedditProvider } from "../src/providers/reddit.js";
import { createYouTubeProvider } from "../src/providers/youtube.js";
import { createDiscordProvider } from "../src/providers/discord.js";
import { isTransientPublishError } from "../src/lib/publish-retry.js";

const media = (count: number) => Array.from({ length: count }, (_, i) => `https://example.test/${i}.png`);
describe.each([
  { platform: "instagram" as const, create: createMetaProvider },
  { platform: "reddit" as const, create: createRedditProvider },
  { platform: "youtube" as const, create: createYouTubeProvider },
])("$platform rejects excess media without side effects", ({ platform, create }) => {
  it.each([2, 500])("rejects %i before credential reads/refresh/uploads", async (count) => {
    const fetchImpl = vi.fn<typeof fetch>(); const resolveCredentials = vi.fn(async () => undefined);
    const provider = create({ fetchImpl, resolveCredentials });
    const error = await provider.publishPost({ platform, connectionId: "fixture", accountId: "fixture", text: "Fixture", mediaUrls: media(count) }).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: expect.stringContaining("supports at most 1 media URL") });
    expect(isTransientPublishError(error)).toBe(false); expect(resolveCredentials).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("allows the exact count to existing credential validation", async () => {
    const fetchImpl = vi.fn<typeof fetch>(); const resolveCredentials = vi.fn(async () => undefined);
    const provider = create({ fetchImpl, resolveCredentials });
    await expect(provider.publishPost({ platform, connectionId: "fixture", accountId: "fixture", text: "Fixture", mediaUrls: media(1) })).rejects.toThrow("credentials not found");
    expect(resolveCredentials).toHaveBeenCalledOnce(); expect(fetchImpl).not.toHaveBeenCalled();
  });
});
describe("Discord image embed count", () => {
  it.each([11, 500])("rejects %i before webhook resolution or HTTP", async (count) => {
    const fetchImpl = vi.fn<typeof fetch>(); const resolveWebhookUrl = vi.fn(async () => undefined);
    const provider = createDiscordProvider({ fetchImpl, resolveWebhookUrl });
    const error = await provider.publishPost({ platform: "discord", connectionId: "fixture", accountId: "fixture", text: "Fixture", mediaUrls: media(count) }).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: expect.stringContaining("supports at most 10 media URLs") });
    expect(isTransientPublishError(error)).toBe(false); expect(resolveWebhookUrl).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([0, 1, 10])("preserves all %i allowed embeds through mocked delivery", async (count) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: "fixture-message" }));
    const provider = createDiscordProvider({ fetchImpl, resolveWebhookUrl: async () => "https://discord.com/api/webhooks/fixture/token" });
    await provider.publishPost({ platform: "discord", connectionId: "fixture", accountId: "fixture", text: "Fixture", mediaUrls: media(count) });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)); expect(body.embeds ?? []).toEqual(media(count).map((url) => ({ image: { url } })));
  });
});
