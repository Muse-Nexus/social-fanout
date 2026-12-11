import { createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { fetchSafePublicUrl } from "./ssrf.js";

/**
 * TikTok photo posts accept only PULL_FROM_URL, and TikTok fetches each image
 * itself from a domain or URL prefix the app has verified in the TikTok
 * developer portal. Customer images live on arbitrary hosts (Shopify, S3, …),
 * so the TikTok provider hands TikTok short-lived signed URLs on our own
 * origin instead. This route checks the signature and expiry, then streams the
 * original image through the SSRF-safe fetcher. It relays nothing else: only
 * JPEG/WebP bodies under TikTok's 20 MB per-image limit, no redirects to the
 * caller, and every token names exactly one source URL.
 */

export const TIKTOK_PHOTO_RELAY_PATH = "/v1/tiktok-photos/";
export const TIKTOK_PHOTO_MAX_BYTES = 20 * 1024 * 1024;
// TikTok downloads within an hour of init; leave headroom for slow processing.
export const TIKTOK_PHOTO_RELAY_TTL_MS = 2 * 60 * 60 * 1000;
const ALLOWED_TYPES = new Set(["image/jpeg", "image/webp"]);
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{43}$/;

export type TikTokPhotoRelayOptions = {
  secret: string;
  /** Public origin TikTok fetches from, e.g. https://socialfanout.com. */
  origin: string;
  now?: () => number;
  ttlMs?: number;
  /** Network-free test fixture only; production uses the pinned transport. */
  fetchImpl?: typeof fetch;
};

export type TikTokPhotoRelay = {
  signUrl(sourceUrl: string): string;
  router: Router;
};

function relayKey(secret: string): Buffer {
  return createHmac("sha256", secret).update("sf-tiktok-photo-relay-v1").digest();
}

export function createTikTokPhotoRelay(
  options: TikTokPhotoRelayOptions,
): TikTokPhotoRelay {
  if (!options.secret || options.secret.length < 16) {
    throw new Error("TikTok photo relay requires a server secret of at least 16 characters");
  }
  const origin = new URL(options.origin);
  if (origin.protocol !== "https:" && origin.hostname !== "localhost") {
    throw new Error("TikTok photo relay origin must be https");
  }
  const key = relayKey(options.secret);
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? TIKTOK_PHOTO_RELAY_TTL_MS;
  const sign = (payload: string) =>
    createHmac("sha256", key).update(payload).digest("base64url");

  function signUrl(sourceUrl: string): string {
    const parsed = new URL(sourceUrl);
    if (parsed.protocol !== "https:") {
      throw new Error("TikTok photo URLs must be public HTTPS URLs");
    }
    const payload = Buffer.from(
      JSON.stringify({ u: parsed.toString(), e: now() + ttlMs }),
      "utf8",
    ).toString("base64url");
    return `${origin.origin}${TIKTOK_PHOTO_RELAY_PATH}${payload}.${sign(payload)}`;
  }

  function verify(token: string): string | undefined {
    if (!TOKEN_PATTERN.test(token)) return undefined;
    const [payload, signature] = token.split(".") as [string, string];
    const expected = Buffer.from(sign(payload), "utf8");
    const actual = Buffer.from(signature, "utf8");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return undefined;
    }
    try {
      const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
        u?: unknown;
        e?: unknown;
      };
      if (typeof decoded.u !== "string" || typeof decoded.e !== "number") return undefined;
      if (!Number.isFinite(decoded.e) || decoded.e < now()) return undefined;
      return decoded.u;
    } catch {
      return undefined;
    }
  }

  const router = Router();
  router.get(`${TIKTOK_PHOTO_RELAY_PATH}:token`, async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.set("X-Robots-Tag", "noindex");
    const sourceUrl = verify(String(req.params.token));
    if (!sourceUrl) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    let upstream: Response;
    try {
      upstream = await fetchSafePublicUrl(sourceUrl, {
        maxBytes: TIKTOK_PHOTO_MAX_BYTES,
        deadlineMs: 60_000,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    } catch {
      res.status(502).type("text/plain").send("Source image unavailable");
      return;
    }
    const type = (upstream.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    if (!upstream.ok || !ALLOWED_TYPES.has(type)) {
      await upstream.body?.cancel().catch(() => undefined);
      res
        .status(upstream.ok ? 415 : 502)
        .type("text/plain")
        .send(upstream.ok ? "TikTok photos must be JPEG or WebP" : "Source image unavailable");
      return;
    }
    let body: Buffer;
    try {
      body = Buffer.from(await upstream.arrayBuffer());
    } catch {
      res.status(502).type("text/plain").send("Source image unavailable");
      return;
    }
    if (body.length === 0 || body.length > TIKTOK_PHOTO_MAX_BYTES) {
      res.status(413).type("text/plain").send("Image too large");
      return;
    }
    res.status(200).type(type).set("Content-Length", String(body.length)).send(body);
  });

  return { signUrl, router };
}

/** TikTok refuses redirects, and www.socialfanout.com 308s to the apex. */
export function tiktokPhotoRelayOrigin(publicBaseUrl: string | undefined): string {
  const url = new URL(publicBaseUrl || "https://socialfanout.com");
  if (url.hostname === "www.socialfanout.com") url.hostname = "socialfanout.com";
  return url.origin;
}
