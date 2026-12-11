import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  createTikTokPhotoRelay,
  tiktokPhotoRelayOrigin,
  TIKTOK_PHOTO_RELAY_PATH,
} from "../src/lib/tiktok-photo-relay.js";

const SECRET = "relay-test-secret-0123456789";
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function setup(options: { now?: () => number; fetchImpl?: typeof fetch } = {}) {
  const fetchImpl =
    options.fetchImpl ??
    (vi.fn(async () => new Response(jpeg, { headers: { "content-type": "image/jpeg" } })) as unknown as typeof fetch);
  const relay = createTikTokPhotoRelay({ secret: SECRET, origin: "https://socialfanout.com", fetchImpl, ...(options.now ? { now: options.now } : {}) });
  const app = express();
  app.use(relay.router);
  return { relay, app, fetchImpl };
}
const pathOf = (url: string) => new URL(url).pathname;

describe("TikTok photo relay", () => {
  it("signs URLs on the relay prefix and streams the exact source image", async () => {
    const { relay, app, fetchImpl } = setup();
    const signed = relay.signUrl("https://cdn.example.com/a.jpg?v=1");
    expect(signed.startsWith(`https://socialfanout.com${TIKTOK_PHOTO_RELAY_PATH}`)).toBe(true);
    const res = await request(app).get(pathOf(signed)).expect(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(new Uint8Array(res.body)).toEqual(jpeg);
    expect((fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0]).toBe("https://cdn.example.com/a.jpg?v=1");
  });

  it("rejects tampered, foreign-key and expired tokens without fetching", async () => {
    let clock = 1_000;
    const { relay, app, fetchImpl } = setup({ now: () => clock });
    const signed = relay.signUrl("https://cdn.example.com/a.jpg");
    const token = pathOf(signed).slice(TIKTOK_PHOTO_RELAY_PATH.length);
    const [payload, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ u: "https://evil.example/x.jpg", e: 9e15 })).toString("base64url");
    await request(app).get(`${TIKTOK_PHOTO_RELAY_PATH}${forged}.${sig}`).expect(404);
    const other = createTikTokPhotoRelay({ secret: "another-secret-0123456789", origin: "https://socialfanout.com" });
    await request(app).get(pathOf(other.signUrl("https://cdn.example.com/a.jpg"))).expect(404);
    await request(app).get(`${TIKTOK_PHOTO_RELAY_PATH}${payload}.not-a-signature`).expect(404);
    clock += 3 * 60 * 60 * 1000;
    await request(app).get(pathOf(signed)).expect(404);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses non JPEG/WebP sources", async () => {
    const fetchImpl = vi.fn(async () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } })) as unknown as typeof fetch;
    const { relay, app } = setup({ fetchImpl });
    await request(app).get(pathOf(relay.signUrl("https://cdn.example.com/a.svg"))).expect(415);
  });

  it("refuses http sources at signing time and private hosts at fetch time", async () => {
    const { relay, app } = setup({ fetchImpl: undefined as unknown as typeof fetch });
    expect(() => relay.signUrl("http://cdn.example.com/a.jpg")).toThrow("HTTPS");
    const realRelay = createTikTokPhotoRelay({ secret: SECRET, origin: "https://socialfanout.com" });
    const realApp = express().use(realRelay.router);
    await request(realApp).get(pathOf(realRelay.signUrl("https://127.0.0.1/a.jpg"))).expect(502);
    void app;
  });

  it("uses the apex origin because www redirects", () => {
    expect(tiktokPhotoRelayOrigin("https://www.socialfanout.com/")).toBe("https://socialfanout.com");
    expect(tiktokPhotoRelayOrigin(undefined)).toBe("https://socialfanout.com");
    expect(tiktokPhotoRelayOrigin("https://api.example.com/base")).toBe("https://api.example.com");
  });
});
