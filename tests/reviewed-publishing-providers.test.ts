import { describe, it, expect, vi } from "vitest";
import { createThreadsProvider } from "../src/providers/threads.js";
import { createTwitterProvider } from "../src/providers/twitter.js";
import { createMetaProvider } from "../src/providers/meta.js";
import { createPinterestProvider } from "../src/providers/pinterest.js";
import { createDiscordProvider } from "../src/providers/discord.js";
import { createStrictBlueskyAdapter } from "../src/providers/bluesky-strict.js";

describe("reviewed native dispatch: no provider replay, no mutable credential resolution", () => {
  it("Threads never retries either a failed text creation or an ambiguous image publish", async () => {
    for (const mediaUrls of [[], ["https://art.invalid/file.jpg"]]) {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => {
        if (String(url).endsWith("/123/threads") && mediaUrls.length) return Response.json({ id: "container" });
        return Response.json({ error: { message: "Unsupported post request. Object with ID does not exist" } }, { status: 400 });
      });
      const provider = createThreadsProvider({ fetchImpl });
      await expect(provider.publishStrictPost!({ accountId: "c", connectionId: "c", platform: "threads", text: "Reviewed", mediaUrls }, { userId: "123", accessToken: "synthetic" })).rejects.toThrow();
      expect(fetchImpl).toHaveBeenCalledTimes(mediaUrls.length ? 2 : 1);
      expect(fetchImpl.mock.calls.every(([u]) => !String(u).includes("/me/"))).toBe(true);
    }
  });
  it("X uses snapshot credentials and makes only one native post after a lost response", async () => {
    const resolveCredentials = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(String(url)).toContain("/2/tweets");
      expect((init?.headers as Record<string,string>).Authorization).toBe("Bearer pinned");
      throw new Error("timeout after commit");
    });
    const provider = createTwitterProvider({ clientId: "unused", clientSecret: "unused", resolveCredentials, fetchImpl });
    await expect(provider.publishStrictPost!({ accountId:"c", connectionId:"c", platform:"twitter", text:"Reviewed" }, { accessToken:"pinned", refreshToken:"never-used", expiresAt:0, user:{id:"123"} })).rejects.toThrow("timeout");
    expect(fetchImpl).toHaveBeenCalledOnce(); expect(resolveCredentials).not.toHaveBeenCalled();
  });
  it("Facebook refuses implicit/default Page selection before any HTTP", async () => {
    const publishFacebookPagePost = vi.fn(async () => ({ id:"native" }));
    const provider = createMetaProvider({ publishAdapter: { publishFacebookPagePost, publishInstagramPost:vi.fn() } });
    const credentials = { userAccessToken:"unused", defaultPageId:"1", pages:[{id:"1",name:"Original",accessToken:"pinned"}] };
    await expect(provider.publishStrictPost!({accountId:"c",connectionId:"c",platform:"facebook",text:"Reviewed"},credentials)).rejects.toThrow("explicit");
    await provider.publishStrictPost!({accountId:"c",connectionId:"c",platform:"facebook",text:"Reviewed",pageId:"1"},credentials);
    expect(publishFacebookPagePost).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({pageId:"1",pageAccessToken:"pinned"}));
  });
  it("Pinterest binds the explicit Board and reviewed title without token refresh or creation retry", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.pinterest.com/v5/pins");
      expect(JSON.parse(String(init?.body))).toMatchObject({board_id:"123",title:"Exact title",description:"Reviewed"});
      throw new Error("timeout after commit");
    });
    const provider = createPinterestProvider({appId:"unused",appSecret:"unused",fetchImpl});
    await expect(provider.publishStrictPost!({accountId:"c",connectionId:"c",platform:"pinterest",text:"Reviewed",subject:"Exact title",pageId:"123",mediaUrls:["https://art.invalid/a.jpg"]},{accessToken:"pinned",refreshToken:"never-used",refreshedAt:0})).rejects.toThrow("timeout");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("Discord requires a genuine message id; one ambiguous native write is never retried", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_u, init) => init?.method === "POST" ? Response.json({}) : Response.json({id:"123",channel_id:"456"}));
    const provider = createDiscordProvider({fetchImpl});
    await expect(provider.publishStrictPost!({accountId:"c",connectionId:"c",platform:"discord",text:"Reviewed",mediaUrls:[],reviewedTarget:{kind:"channel",id:"456"}},{webhookUrl:"https://discord.com/api/webhooks/123/synthetic",webhook:{channel_id:"456"}})).rejects.toThrow("receipt");
    expect(fetchImpl.mock.calls.filter(([,i]) => i?.method === "POST")).toHaveLength(1);
    expect(String(fetchImpl.mock.calls[1][0])).toBe("https://discord.com/api/webhooks/123/synthetic?wait=true");
    expect(JSON.parse(String((fetchImpl.mock.calls[1][1]?.body as FormData).get("payload_json")))).toMatchObject({allowed_mentions:{parse:[]}});
  });
  it("Bluesky uses one-shot HTTP for final creation even on ExpiredToken; changed DID cannot publish", async () => {
    for (const did of ["did:plc:original", "did:plc:changed"]) {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).endsWith("createSession")
        ? Response.json({did,accessJwt:"synthetic",didDoc:{id:did,service:[{id:`${did}#atproto_pds`,type:"AtprotoPersonalDataServer",serviceEndpoint:"https://pds.example.com"}]}}) : Response.json({error:"ExpiredToken"},{status:401}));
      const adapter = createStrictBlueskyAdapter(fetchImpl);
      await expect(adapter.publish({accountId:"c",connectionId:"c",platform:"bluesky",text:"Reviewed",reviewedTarget:{kind:"account",id:"did:plc:original"}}, {identifier:"handle.invalid",appPassword:"synthetic"})).rejects.toThrow();
      expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("createRecord"))).toHaveLength(did.endsWith("changed") ? 0 : 1);
      expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("refreshSession"))).toBe(false);
    }
  });
});
