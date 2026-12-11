import { CID } from "multiformats/cid";
import { assertSafePublicUrl, fetchSafePublicBearerQuery, fetchSafePublicUrl } from "../lib/ssrf.js";

// Keep remote JSON bounded before parsing. Dispatch each procedure once.
export class BlueskyClient {
  private auth?: { did: string; token: string; service: string; advertisedPds: boolean };
  private readonly service: string;
  constructor(private readonly options: { service: string; fetchImpl?: typeof fetch }) {
    this.service = serviceOrigin(options.service);
  }

  private async request(service: string, procedure: string, body: string | Uint8Array,
    contentType: string, token?: string): Promise<Record<string, any>> {
    const response = await fetchSafePublicUrl(`${service}/xrpc/${procedure}`, {
      fetchImpl: this.options.fetchImpl, maxBytes: 65536, maxRedirects: 0, deadlineMs: 20000,
      method: "POST", headers: { "content-type": contentType,
        ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: typeof body === "string" ? body : new Uint8Array(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error("Bluesky request unavailable"), { status: response.status });
    }
    let data: any;
    try { data = await response.json(); }
    catch { throw new Error("Bluesky response unavailable"); }
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error("Bluesky response unavailable");
    return data;
  }

  async login(input: { identifier: string; password: string }): Promise<void> {
    this.auth = undefined;
    const data = await this.request(this.service, "com.atproto.server.createSession",
      JSON.stringify(input), "application/json");
    if (![data.accessJwt, data.refreshJwt, data.handle, data.did].every(nonempty) ||
      !/^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/.test(data.did) || data.active === false)
      throw new Error("Bluesky authorization unavailable");
    let service = this.service;
    let advertisedPds = false;
    const doc = data.didDoc;
    // Missing/invalid DID documents retain the login service, as the SDK did.
    if (doc && typeof doc === "object" && !Array.isArray(doc) &&
      typeof doc.id === "string" && doc.id.startsWith("did:") && Array.isArray(doc.service)) {
      if (doc.id !== data.did) throw new Error("Bluesky repository author changed");
      const pds = doc.service.find((s: any) => s &&
        (s.id === "#atproto_pds" || s.id === `${doc.id}#atproto_pds`) &&
        s.type === "AtprotoPersonalDataServer" && typeof s.serviceEndpoint === "string");
      if (pds) {
        service = serviceOrigin(pds.serviceEndpoint);
        advertisedPds = true;
      }
    }
    this.auth = { did: data.did, token: data.accessJwt, service, advertisedPds };
  }

  async createVideoUploadAuthorization(signal?: AbortSignal): Promise<{ did: string; token: string }> {
    const auth = this.authenticated();
    // The default login gateway does not identify this account's PDS. A login
    // to a custom origin can itself be the PDS when no service is advertised.
    if (!auth.advertisedPds && auth.service === "https://bsky.social") {
      throw new Error("Bluesky did not identify this account's video upload server.");
    }
    const pds = new URL(auth.service);
    const serviceAuth = new URL("/xrpc/com.atproto.server.getServiceAuth", pds);
    serviceAuth.searchParams.set("aud", `did:web:${pds.host.replaceAll(":", "%3A")}`);
    serviceAuth.searchParams.set("lxm", "com.atproto.repo.uploadBlob");
    serviceAuth.searchParams.set("exp", String(Math.floor(Date.now() / 1000) + 30 * 60));
    const response = await fetchSafePublicBearerQuery(serviceAuth.toString(), auth.token, {
      fetchImpl: this.options.fetchImpl,
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error("Bluesky could not authorize the video upload."), { status: response.status });
    }
    const result: unknown = await response.json().catch(() => undefined);
    const token = result && typeof result === "object" && "token" in result ? result.token : undefined;
    if (typeof token !== "string" || !/^[A-Za-z0-9_.-]{1,16384}$/.test(token)) {
      throw new Error("Bluesky returned an invalid video upload authorization.");
    }
    return { did: auth.did, token };
  }

  async uploadBlob(bytes: Uint8Array, options: { encoding: string }): Promise<{ data: { blob: unknown } }> {
    const auth = this.authenticated();
    const data = await this.request(auth.service, "com.atproto.repo.uploadBlob", bytes, options.encoding, auth.token);
    const blob = data.blob;
    if (!blob || typeof blob !== "object" || Array.isArray(blob) || !nonempty(blob.mimeType) ||
      !("$type" in blob
        ? blob.$type === "blob" && blob.ref && validCid(blob.ref.$link) &&
          Number.isSafeInteger(blob.size) && blob.size === bytes.length
        : validCid(blob.cid)))
      throw new Error("Bluesky image upload unavailable");
    return { data: { blob } };
  }

  async post(record: Record<string, unknown>): Promise<{ uri: string }> {
    const auth = this.authenticated();
    const data = await this.request(auth.service, "com.atproto.repo.createRecord",
      JSON.stringify({ repo: auth.did, collection: "app.bsky.feed.post",
        record: { ...record, $type: "app.bsky.feed.post" } }), "application/json", auth.token);
    const prefix = `at://${auth.did}/app.bsky.feed.post/`;
    if (!nonempty(data.uri) || !data.uri.startsWith(prefix) ||
      !/^[A-Za-z0-9._~:-]{1,512}$/.test(data.uri.slice(prefix.length)) ||
      [".", ".."].includes(data.uri.slice(prefix.length)) || !validCid(data.cid))
      throw new Error("Bluesky post receipt unavailable");
    return { uri: data.uri };
  }

  private authenticated() {
    if (!this.auth) throw new Error("Bluesky authorization unavailable");
    return this.auth;
  }
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function validCid(value: unknown): boolean {
  try { return typeof value === "string" && !!CID.parse(value); } catch { return false; }
}
function serviceOrigin(raw: string): string {
  const url = assertSafePublicUrl(raw);
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("Bluesky service must be an HTTPS origin");
  return url.origin;
}
