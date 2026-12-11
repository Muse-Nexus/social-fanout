import { readFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInboundEmailRouter } from "../src/routes/inbound-email.js";
// @ts-expect-error Production worker code is plain JavaScript.
import { createEmailWorker } from "../scripts/cloudflare-email-worker/src/worker-core.mjs";
// @ts-expect-error Production adapter is plain JavaScript; executes real postal-mime.
import productionWorker from "../scripts/cloudflare-email-worker/src/worker.mjs";

type Capture = { rawKey: string; rawSha256: string; contentSha256: string; rawBytes: number;
  capturedAt: string; expiresAt: string; textTruncated: boolean; htmlTruncated: boolean };
type Payload = { messageId: string; from: string; to: string; subject: string; text: string;
  html?: string; receivedAt: string; headers: Record<string, string>; capture?: Capture;
  humanHandoff: { status: string; observedAt: string; errorCode: string | null }; deliveryMode?: string };
type Envelope = { kind: string; payload: Payload };

const plainMime = "From: owner@example.invalid\r\nTo: support@example.invalid\r\nSubject: Synthetic request\r\nMessage-ID: <synthetic-stable>\r\n\r\nSynthetic request only.";
function fixture(raw = plainMime) {
  const order: string[] = [];
  const queued: Envelope[] = [];
  const objects = new Map<string, { bytes: Uint8Array; customMetadata: Record<string, string> }>();
  const put = vi.fn(async (key: string, bytes: Uint8Array, options: { customMetadata: Record<string, string> }) => {
    order.push("raw"); objects.set(key, { bytes: new Uint8Array(bytes), customMetadata: options.customMetadata });
    return { key, size: bytes.byteLength };
  });
  const head = vi.fn(async (key: string) => {
    const value = objects.get(key);
    return value ? { size: value.bytes.byteLength, customMetadata: value.customMetadata } : null;
  });
  const send = vi.fn(async (body: Envelope) => { order.push("queue"); queued.push(structuredClone(body)); });
  const forward = vi.fn(async () => { order.push("forward"); });
  const reject = vi.fn();
  const message = { raw, rawSize: new TextEncoder().encode(raw).byteLength,
    from: "owner@example.invalid", to: "support@example.invalid",
    headers: new Headers({ "message-id": "synthetic-stable", subject: "Synthetic request" }), forward, setReject: reject };
  const env = { INBOUND_ENDPOINT: "https://synthetic-api.invalid/inbound", INBOUND_SECRET: "synthetic-secret-marker",
    INBOUND_API_ENABLED: "true" as unknown, HUMAN_FALLBACK_ADDRESS: "human-copy@example.invalid",
    SUPPORT_INTAKE_QUEUE: { send }, SUPPORT_RAW: { put, head } };
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    order.push("api"); const payload = JSON.parse(String(init?.body)) as Payload;
    return json({ durableIntake: true, deliveryMode: payload.deliveryMode, messageId: payload.messageId,
      captureContentSha256: payload.capture?.contentSha256 });
  });
  vi.stubGlobal("fetch", fetchImpl);
  return { message, env, order, queued, objects, put, head, send, forward, reject, fetchImpl };
}
function json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status }); }
function queuedMessage(body: unknown) { return { body, ack: vi.fn(), retry: vi.fn() }; }
function parser(text = "synthetic") { return async () => ({ subject: "Synthetic request", text }); }
function attachmentMime(content = "c3ludGhldGlj") {
  return ["From: owner@example.invalid", "To: support@example.invalid", "Subject: Synthetic request",
    "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="synthetic-boundary"', "",
    "--synthetic-boundary", "Content-Type: text/plain", "", "Synthetic request only.",
    "--synthetic-boundary", 'Content-Type: image/png; name="synthetic.png"',
    'Content-Disposition: inline; filename="synthetic.png"', "Content-ID: <synthetic-image>",
    "Content-Transfer-Encoding: base64", "", content, "--synthetic-boundary--", ""].join("\r\n");
}

describe("Cloudflare inbound-email durable handling", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it("declares private raw storage, bounded queue/DLQ, and buffer-only cutover default", () => {
    const config = readFileSync(join(process.cwd(), "scripts/cloudflare-email-worker/wrangler.toml"), "utf8");
    expect(config).toContain('name = "socialfanout-inbox"');
    expect(config).toContain('INBOUND_API_ENABLED = "false"');
    expect(config).toContain('binding = "SUPPORT_RAW"');
    expect(config).toContain('binding = "SUPPORT_INTAKE_QUEUE"');
    expect(config).toContain('dead_letter_queue = "socialfanout-support-intake-dead-letter"');
    expect(config).toContain("max_retries = 20");
    expect(config).not.toMatch(/^\s*HUMAN_FALLBACK_ADDRESS\s*=\s*["']/m);
    expect(config).not.toContain("delivery_delay");
  });

  it.each([undefined, "false", true, "TRUE"])("buffers email and queue retries without any API call when flag is %s", async flag => {
    const f = fixture(); f.env.INBOUND_API_ENABLED = flag;
    await createEmailWorker(parser()).email(f.message, f.env);
    expect(f.order).toEqual(["raw", "forward", "queue"]);
    const message = queuedMessage(f.queued[0]);
    await createEmailWorker(parser()).queue({ messages: [message] }, f.env);
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 300 });
    expect(message.ack).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("stores full MIME before forwarding, awaits durable enqueue before API, and keeps secrets out of queue", async () => {
    const f = fixture();
    await productionWorker.email(f.message, f.env);
    expect(f.order).toEqual(["raw", "forward", "queue", "api"]);
    const payload = f.queued[0].payload;
    expect(new TextDecoder().decode(f.objects.get(payload.capture!.rawKey)!.bytes)).toBe(plainMime);
    expect(payload.capture?.rawKey).toMatch(/^inbound\/[0-9a-f-]{36}\.eml$/);
    expect(Date.parse(payload.capture!.expiresAt) - Date.parse(payload.capture!.capturedAt)).toBe(72 * 60 * 60 * 1000);
    expect(JSON.stringify(f.queued)).not.toMatch(/synthetic-secret-marker|human-copy|https:\/\/synthetic-api/);
    expect(f.reject).not.toHaveBeenCalled();
  });

  it.each(["failed", "not_configured"])("retains original receipt/content through %s forward and API failure, then recovers intake only", async status => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
    const f = fixture(); const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    if (status === "failed") f.forward.mockRejectedValue(new Error("private forwarding details"));
    else f.env.HUMAN_FALLBACK_ADDRESS = "";
    f.fetchImpl.mockImplementation(async () => new Response("private endpoint body", { status: 503 }));
    const worker = createEmailWorker(async () => { vi.setSystemTime(new Date("2026-08-30T00:01:00.000Z")); return { text: "unaltered body" }; });
    await worker.email(f.message, f.env);
    expect(f.queued[0].payload.receivedAt).toBe("2026-08-30T00:00:00.000Z");
    expect(f.queued[0].payload.humanHandoff.status).toBe(status);
    expect(f.reject).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-08-30T00:03:00.000Z"));
    const message = queuedMessage(f.queued[0]);
    f.fetchImpl.mockImplementation(async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as Payload;
      expect(payload).toEqual({ ...f.queued[0].payload, deliveryMode: "intake_only" });
      return json({ durableIntake: true, deliveryMode: "intake_only", messageId: payload.messageId,
        captureContentSha256: payload.capture!.contentSha256 });
    });
    await worker.queue({ messages: [message] }, f.env);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(f.forward).toHaveBeenCalledTimes(status === "failed" ? 1 : 0);
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(/private forwarding|private endpoint|owner@example|human-copy/);
  });

  it("preserves screenshots and inline signature attachments in private raw capture without an AI reply", async () => {
    const raw = attachmentMime(); const f = fixture(raw);
    await productionWorker.email(f.message, f.env);
    expect(f.reject).not.toHaveBeenCalled(); expect(f.forward).toHaveBeenCalledOnce();
    expect(new TextDecoder().decode(f.objects.get(f.queued[0].payload.capture!.rawKey)!.bytes)).toBe(raw);
    expect(JSON.parse(String(f.fetchImpl.mock.calls[0][1]?.body)).deliveryMode).toBe("intake_only");
    expect(JSON.stringify(f.queued)).not.toContain("c3ludGhldGlj");
  });

  it("changes canonical identity for different attachments but not mutable transit headers or MIME boundaries", async () => {
    const a = fixture(attachmentMime()); await productionWorker.email(a.message, a.env);
    const b = fixture("Received: synthetic transit\r\n" + attachmentMime().replaceAll("synthetic-boundary", "other-boundary"));
    await productionWorker.email(b.message, b.env);
    const c = fixture(attachmentMime("ZGlmZmVyZW50")); await productionWorker.email(c.message, c.env);
    expect(a.queued[0].payload.capture!.rawSha256).not.toBe(b.queued[0].payload.capture!.rawSha256);
    expect(a.queued[0].payload.capture!.contentSha256).toBe(b.queued[0].payload.capture!.contentSha256);
    expect(a.queued[0].payload.text).toBe(c.queued[0].payload.text);
    expect(a.queued[0].payload.capture!.contentSha256).not.toBe(c.queued[0].payload.capture!.contentSha256);
  });

  it("explicitly marks bounded previews and distinguishes requests with the same preview", async () => {
    const a = fixture(); await createEmailWorker(parser("a".repeat(9000) + "first")).email(a.message, a.env);
    const b = fixture(); await createEmailWorker(parser("a".repeat(9000) + "second")).email(b.message, b.env);
    expect(a.queued[0].payload.text.length).toBe(4096);
    expect(a.queued[0].payload.capture?.textTruncated).toBe(true);
    expect(a.queued[0].payload.text).toBe(b.queued[0].payload.text);
    expect(a.queued[0].payload.capture?.contentSha256).not.toBe(b.queued[0].payload.capture?.contentSha256);
    expect(JSON.parse(String(a.fetchImpl.mock.calls[0][1]?.body)).deliveryMode).toBe("intake_only");
    expect(new TextEncoder().encode(JSON.stringify(a.queued[0])).byteLength).toBeLessThan(90_000);
  });

  it("retains unreadable MIME for human raw review without making an AI claim", async () => {
    const f = fixture();
    await createEmailWorker(async () => { throw new Error("private parse detail"); }).email(f.message, f.env);
    expect(f.queued[0].payload.capture?.textTruncated).toBe(true);
    expect(JSON.parse(String(f.fetchImpl.mock.calls[0][1]?.body)).deliveryMode).toBe("intake_only");
    expect(f.reject).not.toHaveBeenCalled();
  });

  it("rejects oversized raw input before storage, forwarding, queue, or API", async () => {
    const f = fixture(); f.message.rawSize = 25 * 1024 * 1024 + 1;
    await productionWorker.email(f.message, f.env);
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining("25 MiB"));
    expect(f.order).toEqual([]);
  });

  it("enforces the actual stream bound even when the advertised raw size is wrong", async () => {
    const f = fixture(); const cancel = vi.fn();
    Object.assign(f.message, { rawSize: 1, raw: new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(25 * 1024 * 1024 + 1)); }, cancel,
    }) });
    await productionWorker.email(f.message, f.env);
    expect(cancel).toHaveBeenCalledOnce(); expect(f.reject).toHaveBeenCalledOnce();
    expect(f.order).toEqual([]);
  });

  it("rejects attachments if their only complete storage path fails without forwarding or submitting partial data", async () => {
    const f = fixture(attachmentMime()); f.put.mockRejectedValue(new Error("private storage detail"));
    await productionWorker.email(f.message, f.env);
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining("complete message"));
    expect(f.forward).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("allows a complete small request to survive raw storage failure through the durable queue", async () => {
    const f = fixture(); f.put.mockRejectedValue(new Error("storage"));
    await createEmailWorker(parser()).email(f.message, f.env);
    expect(f.queued[0].payload.capture).toBeUndefined(); expect(f.queued[0].payload.text).toBe("synthetic");
    expect(f.reject).not.toHaveBeenCalled();
  });

  it("keeps a raw-only recovery record when queue and API fail", async () => {
    const f = fixture(); f.send.mockRejectedValue(new Error("queue"));
    f.fetchImpl.mockImplementation(async () => json({ durableIntake: false }, 503));
    await createEmailWorker(parser()).email(f.message, f.env);
    expect(f.objects.size).toBe(1); expect(f.reject).not.toHaveBeenCalled();
    expect(JSON.parse(String(f.fetchImpl.mock.calls[0][1]?.body)).deliveryMode).toBe("intake_only");
  });

  it("rejects instead of silently accepting when raw, queue, and direct intake all fail", async () => {
    const f = fixture(); f.put.mockRejectedValue(new Error("raw")); f.send.mockRejectedValue(new Error("queue"));
    f.forward.mockRejectedValue(new Error("forward")); f.fetchImpl.mockImplementation(async () => json({ durableIntake: false }, 503));
    await createEmailWorker(parser()).email(f.message, f.env);
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining("not durably recorded"));
  });

  it("does not call a disabled API even if raw and queue fail", async () => {
    const f = fixture(); f.env.INBOUND_API_ENABLED = undefined;
    f.put.mockRejectedValue(new Error("raw")); f.send.mockRejectedValue(new Error("queue"));
    await createEmailWorker(parser()).email(f.message, f.env);
    expect(f.reject).toHaveBeenCalledOnce(); expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([{}, { durableIntake: false }, { durableIntake: true },
    { durableIntake: true, deliveryMode: "intake_only", messageId: "wrong" }])("does not ack incomplete/false receipts: %j", async receipt => {
    const f = fixture(); await createEmailWorker(parser()).email(f.message, f.env);
    f.fetchImpl.mockImplementation(async () => json(receipt));
    const message = queuedMessage(f.queued[0]); await createEmailWorker(parser()).queue({ messages: [message] }, f.env);
    expect(message.ack).not.toHaveBeenCalled(); expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  });

  it("does not ack a capture whose content digest was not durably returned", async () => {
    const f = fixture(); await createEmailWorker(parser()).email(f.message, f.env);
    f.fetchImpl.mockImplementation(async () => json({ durableIntake: true, deliveryMode: "intake_only",
      messageId: f.queued[0].payload.messageId, captureContentSha256: "0".repeat(64) }));
    const message = queuedMessage(f.queued[0]); await createEmailWorker(parser()).queue({ messages: [message] }, f.env);
    expect(message.retry).toHaveBeenCalledOnce(); expect(message.ack).not.toHaveBeenCalled();
  });

  it.each(["missing", "expired", "unsafe_reference"])("does not forward a %s raw capture reference to the API", async condition => {
    const f = fixture(); await createEmailWorker(parser()).email(f.message, f.env);
    f.fetchImpl.mockClear();
    if (condition === "missing") f.objects.clear();
    if (condition === "expired") { vi.useFakeTimers(); vi.setSystemTime(new Date(Date.parse(f.queued[0].payload.capture!.expiresAt) + 1)); }
    if (condition === "unsafe_reference") f.queued[0].payload.capture!.rawKey = "https://private.invalid/secret";
    const message = queuedMessage(f.queued[0]); await createEmailWorker(parser()).queue({ messages: [message] }, f.env);
    expect(f.fetchImpl).not.toHaveBeenCalled(); expect(message.retry).toHaveBeenCalledOnce();
  });

  it("retries a bounded oversized API response without logging its contents", async () => {
    const f = fixture(); await createEmailWorker(parser()).email(f.message, f.env);
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    f.fetchImpl.mockImplementation(async () => new Response("PRIVATE".repeat(2000)));
    const message = queuedMessage(f.queued[0]); await createEmailWorker(parser()).queue({ messages: [message] }, f.env);
    expect(message.retry).toHaveBeenCalledOnce(); expect(JSON.stringify(logs.mock.calls)).not.toContain("PRIVATE");
  });

  it("generates an opaque stable ID once and preserves it on queue recovery", async () => {
    const f = fixture(); f.message.headers.delete("message-id");
    await createEmailWorker(parser()).email(f.message, f.env);
    expect(f.queued[0].payload.messageId).toMatch(/^inbound-[0-9a-f-]{36}$/);
    expect(f.queued[0].payload.messageId).not.toContain("owner");
    const message = queuedMessage(f.queued[0]); await createEmailWorker(parser()).queue({ messages: [message] }, f.env);
    expect(message.ack).toHaveBeenCalledOnce();
  });

  it("passes only necessary suppression facts and actual worker traffic suppresses the API reply", async () => {
    const f = fixture();
    f.message.headers.set("Auto-Submitted", "auto-replied");
    f.message.headers.set("List-Unsubscribe", "https://private.invalid/unsubscribe/token");
    f.message.headers.set("Authorization", "private-header");
    await createEmailWorker(parser()).email(f.message, f.env);
    const payload = f.queued[0].payload;
    expect(payload.headers).toEqual({ "auto-submitted": "auto-generated", "list-unsubscribe": "present" });
    const complete = vi.fn(); const send = vi.fn(); const rpc = vi.fn(async () => json([{
      inbound_id: "synthetic-row", reply_status: "received", reply_claimed: false,
      human_handoff_status: "delivered", human_review_required: true,
      first_received_at: payload.receivedAt, capture_content_sha256: payload.capture!.contentSha256,
    }]));
    const app = express(); app.use(express.json());
    app.use(createInboundEmailRouter({ sharedSecret: "synthetic-secret", supabaseUrl: "https://synthetic-db.invalid",
      supabaseServiceRoleKey: "synthetic-marker", fetchImpl: rpc,
      anthropic: { isConfigured: () => true, model: () => "synthetic", complete }, mailer: { isConfigured: () => true, send } }));
    const response = await request(app).post("/v1/inbound/email").set("x-inbound-secret", "synthetic-secret").send(payload);
    expect(response.status).toBe(202); expect(response.body.reason).toBe("auto_submitted");
    expect(complete).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  });

  it("recovers a real attachment-bearing worker payload through the actual intake-only route without AI/mail/analytics", async () => {
    const f = fixture(attachmentMime()); f.env.INBOUND_API_ENABLED = "false";
    await productionWorker.email(f.message, f.env);
    const payload = f.queued[0].payload;
    const complete = vi.fn(); const send = vi.fn(); const record = vi.fn();
    const rpc = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.p_claim_reply).toBe(false);
      expect(body.p_payload.capture.contentSha256).toBe(payload.capture!.contentSha256);
      return json([{ inbound_id: "synthetic-row", reply_status: "received", reply_claimed: false,
        human_handoff_status: "delivered", human_review_required: true,
        first_received_at: payload.receivedAt, capture_content_sha256: payload.capture!.contentSha256 }]);
    });
    const app = express(); app.use(express.json());
    app.use(createInboundEmailRouter({ sharedSecret: "synthetic-secret-marker", supabaseUrl: "https://synthetic-db.invalid",
      supabaseServiceRoleKey: "synthetic-marker", fetchImpl: rpc,
      anthropic: { isConfigured: () => true, model: () => "synthetic", complete },
      mailer: { isConfigured: () => true, send }, analytics: { isConfigured: () => true, record } }));
    f.env.INBOUND_API_ENABLED = "true";
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const result = await request(app).post("/v1/inbound/email")
        .set("x-inbound-secret", "synthetic-secret-marker").send(JSON.parse(String(init?.body)));
      return json(result.body, result.status);
    }));
    const message = queuedMessage(f.queued[0]); await productionWorker.queue({ messages: [message] }, f.env);
    expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledOnce(); expect(complete).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled(); expect(record).not.toHaveBeenCalled();
    expect(f.forward).toHaveBeenCalledOnce();
  });
});
