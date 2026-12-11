import type { BlueskyCredentials } from "./bluesky.js";
import type { PublishRequest, PublishResult } from "../adapters/types.js";
import { fetchSafePublicUrl } from "../lib/ssrf.js";
import { blueskyLinkFacets } from "./bluesky-richtext.js";

/** Explicit one-shot HTTP. The SDK's expired-session replay is intentionally absent. */
export function createStrictBlueskyAdapter(injectedFetch?: typeof fetch) {
  const fetchImpl = injectedFetch ?? fetch;
  async function session(credentials: BlueskyCredentials) {
    if (credentials.service && credentials.service.replace(/\/$/, "") !== "https://bsky.social") throw new Error("Reviewed Bluesky posting requires bsky.social");
    const response = await fetchImpl("https://bsky.social/xrpc/com.atproto.server.createSession", {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: credentials.identifier, password: credentials.appPassword }),
    });
    const data = await response.json() as { did?: string; accessJwt?: string; didDoc?: { id?: string; service?: Array<{id?:string;type?:string;serviceEndpoint?:unknown}> } };
    if (!response.ok || !data.did?.startsWith("did:") || !data.accessJwt) throw new Error("Bluesky authorization unavailable");
    const service = data.didDoc?.service?.find((s) => s.id === `${data.did}#atproto_pds` || s.id === "#atproto_pds");
    if (data.didDoc?.id !== data.did || service?.type !== "AtprotoPersonalDataServer" || typeof service.serviceEndpoint !== "string") throw new Error("Bluesky repository service unavailable");
    const pds = new URL(service.serviceEndpoint);
    if (pds.protocol !== "https:" || pds.username || pds.password || pds.port || pds.search || pds.hash || pds.pathname !== "/") throw new Error("Bluesky repository service invalid");
    return { did: data.did, accessJwt: data.accessJwt, pds: pds.origin };
  }
  return {
    async target(credentials: BlueskyCredentials) { return (await session(credentials)).did; },
    async publish(request: PublishRequest, credentials: BlueskyCredentials): Promise<PublishResult> {
      if (request.platform !== "bluesky" || !request.reviewedTarget || (request.mediaUrls?.length ?? 0) > 4 ||
        [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(request.text)].length > 300) throw new Error("Invalid reviewed Bluesky post");
      const auth = await session(credentials);
      if (auth.did !== request.reviewedTarget.id || request.reviewedTarget.kind !== "account") throw new Error("Bluesky author changed");
      const images = [];
      for (const url of request.mediaUrls ?? []) {
        const image = await fetchSafePublicUrl(url, { fetchImpl: injectedFetch, maxBytes: 1_000_000 });
        const type = image.headers.get("content-type") ?? "";
        if (!image.ok || !["image/png", "image/jpeg", "image/webp"].includes(type)) throw new Error("Reviewed Bluesky image unavailable");
        const bytes = new Uint8Array(await image.arrayBuffer());
        if (bytes.length > 1_000_000) throw new Error("Bluesky image too large");
        const upload = await fetchSafePublicUrl(`${auth.pds}/xrpc/com.atproto.repo.uploadBlob`, {
          fetchImpl: injectedFetch, maxBytes: 65536, maxRedirects: 0, deadlineMs: 20000,
          method: "POST", headers: { authorization: `Bearer ${auth.accessJwt}`, "content-type": type }, body: bytes,
        });
        const result = await upload.json() as { blob?: unknown };
        if (!upload.ok || !result.blob) throw new Error("Bluesky image upload unavailable");
        images.push({ image: result.blob, alt: "" });
      }
      const facets = blueskyLinkFacets(request.text);
      const response = await fetchSafePublicUrl(`${auth.pds}/xrpc/com.atproto.repo.createRecord`, {
        fetchImpl: injectedFetch, maxBytes: 65536, maxRedirects: 0, deadlineMs: 20000,
        method: "POST", headers: { authorization: `Bearer ${auth.accessJwt}`, "content-type": "application/json" },
        body: JSON.stringify({ repo: auth.did, collection: "app.bsky.feed.post", record: {
          $type: "app.bsky.feed.post", text: request.text, createdAt: new Date().toISOString(),
          ...(images.length ? { embed: { $type: "app.bsky.embed.images", images } } : {}),
          ...(facets.length ? { facets } : {}),
        } }),
      });
      const result = await response.json() as { uri?: string };
      if (!response.ok || !result.uri?.startsWith(`at://${auth.did}/app.bsky.feed.post/`)) throw new Error("Bluesky post receipt unavailable");
      return { ok: true, provider: "bluesky", providerPostId: result.uri, status: "published" };
    },
  };
}
