import { describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { BlueskyClient } from "../src/providers/bluesky-client.js";
import { createLiveBlueskyCredentialVerifier } from "../src/providers/bluesky-live.js";
import { isTransientPublishError } from "../src/lib/publish-retry.js";

const cid = CID.createV1(0x55, await sha256.digest(new TextEncoder().encode("synthetic"))).toString();
const did = "did:plc:fixture";
const session = { did, handle: "fixture.example", accessJwt: "synthetic-access", refreshJwt: "synthetic-refresh" };
const credentials = { identifier: "fixture.example", password: "synthetic-password" };
const pdsDoc = { id: did, service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.com" }] };
function mockClient(responses: unknown[], service = "https://bsky.social") {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(responses.shift()));
  return { client: new BlueskyClient({ service, fetchImpl }), fetchImpl };
}

describe("bounded native Bluesky client", () => {
  it("routes authenticated writes to the DID PDS and preserves exact record/blob data", async () => {
    const blob = { $type: "blob", ref: { $link: cid }, mimeType: "image/png", size: 3 };
    const { client, fetchImpl } = mockClient([{ ...session, didDoc: pdsDoc }, { blob }, { uri: `at://${did}/app.bsky.feed.post/fixture`, cid }]);
    await client.login(credentials);
    expect(await client.uploadBlob(new Uint8Array([1, 2, 3]), { encoding: "image/png" })).toEqual({ data: { blob } });
    const record = { text: "🌺 Exact text https://example.com", createdAt: "2026-10-23T12:00:00Z", embed: { $type: "app.bsky.embed.images", images: [{ image: blob, alt: "" }] } };
    expect(await client.post(record)).toEqual({ uri: `at://${did}/app.bsky.feed.post/fixture` });
    expect(fetchImpl.mock.calls.map(c => String(c[0]))).toEqual([
      "https://bsky.social/xrpc/com.atproto.server.createSession",
      "https://pds.example.com/xrpc/com.atproto.repo.uploadBlob",
      "https://pds.example.com/xrpc/com.atproto.repo.createRecord",
    ]);
    expect(fetchImpl.mock.calls[0]![1]!.body).toBe(JSON.stringify(credentials));
    expect(new Headers(fetchImpl.mock.calls[0]![1]!.headers).has("authorization")).toBe(false);
    expect(new Headers(fetchImpl.mock.calls[2]![1]!.headers).get("authorization")).toBe("Bearer synthetic-access");
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]!.body))).toEqual({ repo: did, collection: "app.bsky.feed.post", record: { ...record, $type: "app.bsky.feed.post" } });
  });
  it.each([undefined, {}, { service: pdsDoc.service }, { id: did, service: Array(1000).fill({ type: 123, serviceEndpoint: {} }) }])("retains custom public service for absent/invalid DID document %j", async didDoc => {
    const { client, fetchImpl } = mockClient([{ ...session, didDoc }, { uri: `at://${did}/app.bsky.feed.post/fixture`, cid }], "https://custom.example.com");
    await client.login(credentials); await client.post({ text: "unchanged" });
    expect(String(fetchImpl.mock.calls[1]![0])).toBe("https://custom.example.com/xrpc/com.atproto.repo.createRecord");
  });
  it("accepts the fully qualified PDS service ID and legacy blob wire shape", async () => {
    const blob = { cid, mimeType: "image/png" };
    const doc = { ...pdsDoc, service: [{ ...pdsDoc.service[0], id: `${did}#atproto_pds` }] };
    const { client } = mockClient([{ ...session, didDoc: doc }, { blob }]);
    await client.login(credentials);
    expect(await client.uploadBlob(new Uint8Array([1]), { encoding: "image/png" })).toEqual({ data: { blob } });
  });
  it.each([null, [], { ...session, did: 123 }, { ...session, accessJwt: "" }, { ...session, active: false }])("rejects malformed session %j before a write", async value => {
    const { client, fetchImpl } = mockClient([value]);
    await expect(client.login(credentials)).rejects.toThrow();
    await expect(client.post({ text: "must not send" })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("rejects oversized session JSON before schema processing", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ...session, didDoc: { service: Array(5000).fill({ type: 123, serviceEndpoint: {} }) } }));
    const client = new BlueskyClient({ service: "https://bsky.social", fetchImpl });
    await expect(client.login(credentials)).rejects.toThrow();
    await expect(client.post({ text: "must not send" })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("does not expose malformed response bytes in parse errors", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('synthetic-sensitive-response', { headers: { 'content-type': 'application/json' } }));
    const client = new BlueskyClient({ service: "https://bsky.social", fetchImpl });
    await expect(client.login(credentials)).rejects.toThrow("Bluesky response unavailable");
  });
  it.each(["https://127.0.0.1", "http://pds.example.com", "https://user:password@pds.example.com", "https://pds.example.com/?secret=1"]) ("rejects unsafe advertised PDS %s without forwarding token", async endpoint => {
    const { client, fetchImpl } = mockClient([{ ...session, didDoc: { id: did, service: [{ ...pdsDoc.service[0], serviceEndpoint: endpoint }] } }]);
    await expect(client.login(credentials)).rejects.toThrow();
    await expect(client.post({ text: "must not send" })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("rejects a mismatched DID author without a provider write", async () => {
    const { client, fetchImpl } = mockClient([{ ...session, didDoc: { ...pdsDoc, id: "did:plc:other" } }]);
    await expect(client.login(credentials)).rejects.toThrow("author changed");
    await expect(client.post({ text: "must not send" })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("rejects redirects and does not replay login or provider writes", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location: "https://other.example.com" } }));
    const client = new BlueskyClient({ service: "https://bsky.social", fetchImpl });
    await expect(client.login(credentials)).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const writeFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(session))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const writeClient = new BlueskyClient({ service: "https://bsky.social", fetchImpl: writeFetch });
    await writeClient.login(credentials);
    await expect(writeClient.post({ text: "one attempt" })).rejects.toThrow();
    expect(writeFetch).toHaveBeenCalledTimes(2);
  });
  it.each([[429, true], [503, true], [408, true], [401, false], [400, false]])("preserves HTTP %i retry classification without provider error text", async (status, transient) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(session))
      .mockResolvedValueOnce(Response.json({ message: "synthetic-sensitive-error" }, { status }));
    const client = new BlueskyClient({ service: "https://bsky.social", fetchImpl });
    await client.login(credentials);
    const error = await client.post({ text: "unchanged" }).catch(e => e);
    expect(error).toMatchObject({ status, message: "Bluesky request unavailable" });
    expect(isTransientPublishError(error)).toBe(transient);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it.each([{ blob: {} }, { blob: { $type: "blob", cid, ref: { $link: "bad" }, size: 1, mimeType: "image/png" } }, { blob: { $type: "blob", ref: { $link: cid }, size: 99, mimeType: "image/png" } }])("rejects malformed upload receipts %j", async value => {
    const { client } = mockClient([session, value]); await client.login(credentials);
    await expect(client.uploadBlob(new Uint8Array([1]), { encoding: "image/png" })).rejects.toThrow();
  });
  it.each([{ uri: `at://did:plc:other/app.bsky.feed.post/fixture`, cid }, { uri: `at://${did}/app.bsky.feed.post/fixture`, cid: "bad" }])("rejects malformed publication receipt %j", async value => {
    const { client, fetchImpl } = mockClient([session, value]); await client.login(credentials);
    await expect(client.post({ text: "unchanged" })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it("returns safe credential-verification failures without echoing provider text or credentials", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: "synthetic-sensitive-error" }, { status: 401 }));
    const result = await createLiveBlueskyCredentialVerifier({ fetchImpl })({ identifier: credentials.identifier, appPassword: credentials.password });
    expect(result.ok).toBe(false); expect(JSON.stringify(result)).not.toMatch(/synthetic-sensitive|synthetic-password/);
  });
});
