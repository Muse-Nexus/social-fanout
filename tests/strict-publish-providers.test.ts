import { describe, expect, it, vi } from "vitest";
import { createLinkedInProvider } from "../src/providers/linkedin.js";
import { createInstagramProvider } from "../src/providers/instagram.js";

describe("strict native provider snapshots (all HTTP injected)", () => {
  it("LinkedIn writes the pinned member once even after the current connection is retargeted", async () => {
    const resolveCredentials = vi.fn().mockResolvedValue({ accessToken:"new-token",memberId:"other-member" });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      expect(JSON.parse(String(init?.body)).author).toBe("urn:li:person:original-member");
      expect((init?.headers as Record<string,string>).Authorization).toBe("Bearer pinned-token");
      throw new Error("timeout after native write");
    });
    const provider = createLinkedInProvider({ clientId:"synthetic",clientSecret:"synthetic",redirectUri:"https://example.invalid",resolveCredentials,fetchImpl });
    await expect(provider.publishStrictPost!({ accountId:"c",connectionId:"c",platform:"linkedin",text:"Synthetic",mediaUrls:[] },
      { accessToken:"pinned-token",memberId:"original-member" })).rejects.toThrow("timeout");
    expect(fetchImpl).toHaveBeenCalledTimes(1); expect(resolveCredentials).not.toHaveBeenCalled();
  });
  it("LinkedIn organization and multi-image flows have one final social write and do not retry a lost response", async () => {
    let uploads=0; let finalWrites=0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input,init) => {
      const url=String(input);
      if (url.includes("initializeUpload")) return Response.json({value:{uploadUrl:"https://uploads.invalid/u",image:`urn:image:${++uploads}`}});
      if (url.startsWith("https://media.invalid")) return new Response(new Uint8Array([1,2]),{headers:{"content-type":"image/jpeg"}});
      if (url === "https://uploads.invalid/u") return new Response(null,{status:200});
      if (url.endsWith("/rest/posts")) { finalWrites++; expect(JSON.parse(String(init?.body)).author).toBe("urn:li:organization:123"); throw new Error("500 after native commit"); }
      throw new Error(`Unexpected stub call ${url}`);
    });
    const provider=createLinkedInProvider({fetchImpl});
    await expect(provider.publishStrictPost!({accountId:"c",connectionId:"c",platform:"linkedin",text:"Synthetic",mediaUrls:["https://media.invalid/a.jpg","https://media.invalid/b.jpg"]},
      {accessToken:"synthetic",organizationUrn:"urn:li:organization:123"})).rejects.toThrow("500");
    expect(uploads).toBe(2); expect(finalWrites).toBe(1);
  });
  it("Instagram creates one container and one publish call with snapshot target; status polls never recreate", async () => {
    const resolveCredentials=vi.fn().mockResolvedValue({accessToken:"changed",instagramUserId:"other"});
    const fetchImpl=vi.fn<typeof fetch>().mockImplementation(async (input,init) => {
      const url=String(input);
      expect(url).not.toContain("/other/");
      if (url.includes("/original/media_publish")) throw new Error("network timeout after native commit");
      if (url.includes("/original/media")) return Response.json({id:"container"});
      if (url.includes("/container")) return Response.json({status_code:"FINISHED"});
      throw new Error(`Unexpected stub call ${url} ${init?.method}`);
    });
    const provider=createInstagramProvider({fetchImpl,resolveCredentials,sleep:async()=>{}});
    await expect(provider.publishStrictPost!({accountId:"c",connectionId:"c",platform:"instagram",text:"Synthetic",mediaUrls:["https://example.invalid/image.jpg"]},
      {accessToken:"pinned",instagramUserId:"original"})).rejects.toThrow("timeout");
    expect(fetchImpl.mock.calls.filter(([u])=>String(u).includes("media_publish"))).toHaveLength(1);
    expect(fetchImpl.mock.calls.filter(([u])=>String(u).endsWith("/original/media"))).toHaveLength(1);
    expect(resolveCredentials).not.toHaveBeenCalled();
  });
});


describe("LinkedIn strict projection shares the native author resolver", () => {
  it("preserves native precedence for direct/nested organizations and member fallback", () => {
    const provider=createLinkedInProvider();
    expect(provider.resolveStrictPublishTarget!({memberId:"direct",user:{sub:"fallback"}})).toEqual({platform:"linkedin",kind:"member",id:"urn:li:person:direct"});
    expect(provider.resolveStrictPublishTarget!({user:{sub:"fallback"}})).toEqual({platform:"linkedin",kind:"member",id:"urn:li:person:fallback"});
    expect(provider.resolveStrictPublishTarget!({memberId:"member",organization:{urn:"urn:li:organization:222"}})).toEqual({platform:"linkedin",kind:"organization",id:"urn:li:organization:222"});
    expect(provider.resolveStrictPublishTarget!({memberId:"member",organizationUrn:"urn:li:organization:111",organization:{urn:"urn:li:organization:222"}})).toEqual({platform:"linkedin",kind:"organization",id:"urn:li:organization:111"});
    expect(provider.resolveStrictPublishTarget!({accessToken:"secret",profile:{name:"Private"}})).toBeUndefined();
  });
  it("rejects malformed or wrong-kind selected authors without member fallback or provider traffic", async () => {
    const fetchImpl=vi.fn<typeof fetch>();
    const provider=createLinkedInProvider({fetchImpl});
    for (const credentials of [
      {organizationUrn:"not-a-provider-urn",memberId:"valid-member"},
      {organizationUrn:"urn:li:person:other-member",memberId:"valid-member"},
      {organization:{urn:"private@example.invalid"},memberId:"valid-member"},
      {memberId:"private@example.invalid"},
      {memberId:"urn:li:organization:123"},
    ]) {
      expect(provider.resolveStrictPublishTarget!(credentials)).toBeUndefined();
      await expect(provider.publishStrictPost!({accountId:"c",connectionId:"c",platform:"linkedin",text:"Synthetic",mediaUrls:[]},credentials)).rejects.toThrow("unresolved");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("projects the same organization URN the real native snapshot publisher writes", async () => {
    const credentials={memberId:"member",organizationUrn:"urn:li:organization:123",accessToken:"synthetic"};
    const fetchImpl=vi.fn<typeof fetch>().mockResolvedValue(Response.json({id:"urn:li:share:synthetic"}));
    const provider=createLinkedInProvider({fetchImpl});
    const projection=provider.resolveStrictPublishTarget!(credentials)!;
    await provider.publishStrictPost!({accountId:"c",connectionId:"c",platform:"linkedin",text:"Synthetic",mediaUrls:[]},credentials);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)).author).toBe(projection.id);
    expect(projection.kind).toBe("organization");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
