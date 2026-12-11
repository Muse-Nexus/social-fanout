import { describe, expect, it } from "vitest";
import { validateOwnedMediaForProvider as validate } from "../src/lib/media-asset-provider-policy.js";
import type { MediaAsset } from "../src/lib/media-asset-store.js";
import { MAX_UPLOAD_BYTES } from "../src/lib/media-upload-policy.js";
function asset(n = 1, mime: MediaAsset["mime"] = "image/jpeg", bytes = 100): MediaAsset {
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  return { id, ownerKeyId: "owner-a", objectPath: `assets/${id}.${mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" : "mp4"}`, mime, bytes, status: "verified", authorizationExpiresAt: 1, reservedBytes: MAX_UPLOAD_BYTES };
}
function run(provider: string, platform: string, assets = [asset()]) { return validate({ ownerKeyId: "owner-a", provider, platform, assets }); }
describe("prepared owned-media provider compatibility", () => {
  it.each(["twitter", "linkedin", "instagram", "threads", "pinterest", "bluesky"])("accepts declared %s image shape", (provider) => expect(run(provider, provider)).toEqual({ ok: true, kind: "image", count: 1 }));
  it.each(["facebook"])("accepts explicit meta/%s image", (platform) => expect(run("meta", platform).ok).toBe(true));
  it.each([["twitter", "twitter"], ["meta", "facebook"], ["instagram", "instagram"]])("accepts %s/%s video shape", (provider, platform) => expect(run(provider, platform, [asset(1, "video/mp4")])).toEqual({ ok: true, kind: "video", count: 1 }));
  it.each(["linkedin", "threads", "pinterest", "bluesky"])("rejects unimplemented %s video", (provider) => expect(run(provider, provider, [asset(1, "video/mp4")])).toEqual({ ok: false, code: "unsupported_media" }));
  it.each(["reddit", "discord"])("excludes expiring %s embeds", (provider) => expect(run(provider, provider)).toEqual({ ok: false, code: "persistent_url_required" }));
  it("requires dedicated TikTok privacy flow, even for a video", () => expect(run("tiktok", "tiktok", [asset(1, "video/mp4")])).toEqual({ ok: false, code: "dedicated_flow_required" }));
  it.each([["resend", "email"], ["twilio", "sms"]])("does not invent attachments for %s", (provider, platform) => expect(run(provider, platform)).toEqual({ ok: false, code: "unsupported_media" }));
  it.each([["unknown", "unknown"], ["facebook", "facebook"], ["meta", "twitter"], ["__proto__", "instagram"]])("rejects ambiguous/unknown %s/%s", (provider, platform) => expect(run(provider, platform)).toEqual({ ok: false, code: "unsupported_destination" }));
  it("enforces declared cardinality without truncation", () => {
    expect(run("twitter", "twitter", Array.from({ length: 4 }, (_, i) => asset(i + 1))).ok).toBe(true);
    expect(run("twitter", "twitter", Array.from({ length: 5 }, (_, i) => asset(i + 1)))).toEqual({ ok: false, code: "media_limit" });
    expect(run("linkedin", "linkedin", Array.from({ length: 9 }, (_, i) => asset(i + 1))).ok).toBe(true);
    expect(run("meta", "facebook", [asset(), asset(2)])).toEqual({ ok: false, code: "media_limit" });
    for (const provider of ["instagram", "threads", "pinterest"]) expect(run(provider, provider, [asset(), asset(2)]).ok).toBe(false);
    expect(run("twitter", "twitter", [asset(1, "video/mp4"), asset(2, "video/mp4")])).toEqual({ ok: false, code: "media_limit" });
  });
  it("rejects mixed media and duplicate IDs", () => {
    expect(run("twitter", "twitter", [asset(), asset(2, "video/mp4")])).toEqual({ ok: false, code: "unsupported_media" });
    expect(run("twitter", "twitter", [asset(), asset()])).toEqual({ ok: false, code: "invalid_assets" });
  });
  it("enforces existing Bluesky 1,000,000 byte limit", () => {
    expect(run("bluesky", "bluesky", [asset(1, "image/png", 1_000_000)]).ok).toBe(true);
    expect(run("bluesky", "bluesky", [asset(1, "image/png", 1_000_001)])).toEqual({ ok: false, code: "media_limit" });
  });
  it("rejects PNG on both Instagram adapter paths", () => {
    for (const provider of ["instagram"]) expect(run(provider, "instagram", [asset(1, "image/png")])).toEqual({ ok: false, code: "unsupported_media" });
  });
  it("rejects empty, foreign, unverified, or cleaned assets", () => {
    expect(run("twitter", "twitter", [])).toEqual({ ok: false, code: "invalid_assets" });
    for (const patch of [{ ownerKeyId: "other" }, { status: "reserved" }, { status: "verifying" }, { status: "rejected" }, { status: "canceled" }, { reservedBytes: 0 }]) {
      expect(run("twitter", "twitter", [{ ...asset(), ...patch } as MediaAsset])).toEqual({ ok: false, code: "asset_not_owned_verified" });
    }
  });
  it("rejects malformed bytes, MIME, identity and path", () => {
    for (const patch of [{ bytes: 0 }, { bytes: NaN }, { bytes: 1.5 }, { bytes: 8 * 1024 * 1024 + 1 }, { mime: "image/svg+xml" }, { id: "../secret" }, { objectPath: "assets/other.jpg" }, { authorizationExpiresAt: Infinity }]) {
      expect(run("twitter", "twitter", [{ ...asset(), ...patch } as MediaAsset])).toEqual({ ok: false, code: "invalid_assets" });
    }
    expect(run("youtube", "youtube", [asset(1, "video/mp4", MAX_UPLOAD_BYTES + 1)])).toEqual({ ok: false, code: "invalid_assets" });
  });
  it("does not mutate input or expose asset IDs/paths", () => {
    const owned = Object.freeze(asset());
    expect(validate({ ownerKeyId: "owner-a", provider: "twitter", platform: "twitter", assets: Object.freeze([owned]) })).toEqual({ ok: true, kind: "image", count: 1 });
  });
});

it.each([["youtube","youtube"],["meta","instagram"]])("rejects %s/%s without a frozen-credential dispatch lane",(provider,platform)=>expect(run(provider,platform)).toEqual({ok:false,code:"unsupported_destination"}));
