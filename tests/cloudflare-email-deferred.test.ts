import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInboundEmailRouter } from "../src/routes/inbound-email.js";
// @ts-expect-error Production worker code is plain JavaScript.
import { createEmailWorker } from "../scripts/cloudflare-email-worker/src/worker-core.mjs";
// @ts-expect-error Exercise the production adapter and its real PostalMime options.
import productionWorker from "../scripts/cloudflare-email-worker/src/worker.mjs";

type RawCapture = { rawKey: string; rawSha256: string; rawBytes: number; capturedAt: string; expiresAt: string };
type Handoff = { status: string; observedAt: string; errorCode: string | null };
type SourcePayload = { messageId: string; from: string; to: string; subject: string;
  headers: Record<string, string>; receivedAt: string; humanHandoff: Handoff; rawCapture: RawCapture };
type RawEnvelope = { kind: string; payload: SourcePayload };
type ApiPayload = Omit<SourcePayload, "rawCapture"> & { text: string; html?: string; deliveryMode?: string;
  capture: RawCapture & { contentSha256: string; textTruncated: boolean; htmlTruncated: boolean } };
type StoredObject = { bytes: Uint8Array; customMetadata: Record<string, string>; size: number };

const MAX_RAW_BYTES = 25 * 1024 * 1024;
const plainMime = ["From: owner@example.invalid", "To: support@example.invalid", "Subject: Synthetic deferred request",
  "Message-ID: <deferred-stable@example.invalid>", "", "Synthetic deferred request only."].join("\r\n");
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const queuedMessage = (body: unknown) => ({ body, ack: vi.fn(), retry: vi.fn() });
const parseFixture = () => vi.fn(async (_raw: ArrayBuffer) => ({ subject: "Synthetic deferred request", text: "Synthetic body" }));

function attachmentMime(base64 = "c3ludGhldGlj") {
  return ["From: owner@example.invalid", "To: support@example.invalid", "Subject: Synthetic deferred request",
    "Message-ID: <deferred-stable@example.invalid>", "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="deferred-boundary"', "", "--deferred-boundary",
    "Content-Type: text/plain; charset=UTF-8", "", "Synthetic deferred request only.", "--deferred-boundary",
    'Content-Type: image/png; name="synthetic.png"', 'Content-Disposition: inline; filename="synthetic.png"',
    "Content-ID: <synthetic-image>", "Content-Transfer-Encoding: base64", "", base64,
    "--deferred-boundary--", ""].join("\r\n");
}

function fixture(raw: string | ReadableStream<Uint8Array> = plainMime) {
  const order: string[] = [];
  const queued: RawEnvelope[] = [];
  const apiBodies: ApiPayload[] = [];
  const objects = new Map<string, StoredObject>();
  const put = vi.fn(async (key: string, bytes: Uint8Array, options: { sha256: string; customMetadata: Record<string, string> }) => {
    order.push("raw");
    // The mock enforces the R2 expected-checksum contract instead of silently accepting any bytes.
    expect(options.sha256).toBe(hash(bytes));
    objects.set(key, { bytes: new Uint8Array(bytes), size: bytes.byteLength, customMetadata: { ...options.customMetadata } });
    return { key, size: bytes.byteLength };
  });
  const get = vi.fn(async (key: string) => {
    order.push("get");
    const object = objects.get(key);
    return object ? { key, size: object.size, customMetadata: { ...object.customMetadata },
      body: new Response(object.bytes as BodyInit).body } : null;
  });
  const head = vi.fn(async (key: string) => {
    const object = objects.get(key);
    return object ? { size: object.size, customMetadata: { ...object.customMetadata } } : null;
  });
  const send = vi.fn(async (body: RawEnvelope) => { order.push("queue"); queued.push(structuredClone(body)); });
  const forward = vi.fn(async (_to: string) => { order.push("forward"); });
  const reject = vi.fn();
  const message = { raw, rawSize: typeof raw === "string" ? Buffer.byteLength(raw) : 1,
    from: "owner@example.invalid", to: "support@example.invalid",
    headers: new Headers({ "message-id": "<deferred-stable@example.invalid>", subject: "Synthetic deferred request" }),
    forward, setReject: reject };
  const env = { INBOUND_DEFERRED_PARSE: "true" as unknown, INBOUND_API_ENABLED: "true" as unknown,
    INBOUND_ENDPOINT: "https://synthetic-api.invalid/inbound", INBOUND_SECRET: "synthetic-secret-marker",
    HUMAN_FALLBACK_ADDRESS: "human-copy@example.invalid", SUPPORT_RAW: { put, get, head }, SUPPORT_INTAKE_QUEUE: { send } };
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    order.push("api");
    const payload = JSON.parse(String(init?.body)) as ApiPayload; apiBodies.push(payload);
    return json({ durableIntake: true, deliveryMode: payload.deliveryMode, messageId: payload.messageId,
      captureContentSha256: payload.capture?.contentSha256 });
  });
  vi.stubGlobal("fetch", fetchImpl);
  return { env, message, objects, queued, apiBodies, order, put, get, head, send, forward, reject, fetchImpl };
}

type Fixture = ReturnType<typeof fixture>;
function stored(f: Fixture) { return f.objects.get(f.queued[0].payload.rawCapture.rawKey)!; }
async function recover(f: Fixture, worker = createEmailWorker(parseFixture())) {
  const message = queuedMessage(f.queued[0]);
  await worker.queue({ messages: [message] }, f.env);
  return message;
}
function expectDenied(f: Fixture, message: ReturnType<typeof queuedMessage>, parse: ReturnType<typeof parseFixture>) {
  expect(message.ack).not.toHaveBeenCalled(); expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  expect(f.fetchImpl).not.toHaveBeenCalled(); expect(parse).not.toHaveBeenCalled();
  expect(f.put).toHaveBeenCalledOnce(); expect(f.forward).toHaveBeenCalledOnce();
}

describe("Deferred email capture and queue recovery", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it("captures and binds a small raw reference before forwarding/enqueue, without parsing or calling the API", async () => {
    const f = fixture(); const parse = parseFixture();
    f.message.headers.set("Authorization", "private-authorization");
    f.message.headers.set("Auto-Submitted", "auto-replied");
    f.message.headers.set("List-Unsubscribe", "https://private.invalid/unsubscribe/token");
    await createEmailWorker(parse).email(f.message, f.env);
    expect(f.order).toEqual(["raw", "forward", "queue"]);
    expect(parse).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.reject).not.toHaveBeenCalled(); expect(f.queued[0].kind).toBe("support-raw-v2");
    const p = f.queued[0].payload;
    expect(Object.keys(p).sort()).toEqual(["messageId", "from", "to", "subject", "headers", "receivedAt", "humanHandoff", "rawCapture"].sort());
    expect(Object.keys(p.rawCapture).sort()).toEqual(["rawKey", "rawSha256", "rawBytes", "capturedAt", "expiresAt"].sort());
    expect(Buffer.byteLength(JSON.stringify(f.queued[0]))).toBeLessThanOrEqual(16_384);
    expect(p.headers).toEqual({ "auto-submitted": "auto-generated", "list-unsubscribe": "present" });
    expect(stored(f).bytes).toEqual(new TextEncoder().encode(plainMime));
    expect(stored(f).customMetadata.sourceSha256).toBe(hash(JSON.stringify(["support-source-v2", p.messageId,
      p.from, p.to, p.subject, Object.entries(p.headers).sort(([a], [b]) => a.localeCompare(b)), p.receivedAt])));
    expect(JSON.stringify(f.queued)).not.toMatch(/synthetic-secret-marker|human-copy|private-authorization|unsubscribe\/token|Synthetic deferred request only/);
  });

  it("does not resolve acceptance until the queue send finishes", async () => {
    const f = fixture(); const parse = parseFixture(); let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    f.send.mockImplementation(async () => { f.order.push("queue"); await pending; });
    let finished = false;
    const call = createEmailWorker(parse).email(f.message, f.env).then(() => { finished = true; });
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
    expect(finished).toBe(false); expect(f.order).toEqual(["raw", "forward", "queue"]);
    release(); await call;
    expect(finished).toBe(true); expect(parse).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("awaits raw storage confirmation before either forwarding or queueing", async () => {
    const f = fixture(); let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const originalPut = f.put.getMockImplementation()!;
    f.put.mockImplementation(async (...args) => { await pending; return originalPut(...args); });
    const call = createEmailWorker(parseFixture()).email(f.message, f.env);
    await vi.waitFor(() => expect(f.put).toHaveBeenCalledOnce());
    expect(f.forward).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
    release(); await call;
    expect(f.order).toEqual(["raw", "forward", "queue"]);
  });

  it.each([undefined, "false", true, "TRUE", " true "])("preserves v1 producer behavior unless the opt-in is the literal string true (%s)", async flag => {
    const f = fixture(); f.env.INBOUND_DEFERRED_PARSE = flag; const parse = parseFixture();
    await createEmailWorker(parse).email(f.message, f.env);
    expect(parse).toHaveBeenCalledOnce(); expect(f.queued[0].kind).toBe("support-intake-v1");
    expect(f.fetchImpl).toHaveBeenCalledOnce();
  });

  it.each(["plain", "attachment", "unconfirmed"])("rejects %s input before forward when mandatory private raw retention fails", async kind => {
    const f = fixture(kind === "attachment" ? attachmentMime() : plainMime); const parse = parseFixture();
    if (kind === "unconfirmed") f.put.mockResolvedValue(null as never);
    else f.put.mockRejectedValue(new Error("private storage details"));
    await createEmailWorker(parse).email(f.message, f.env);
    expect(f.reject).toHaveBeenCalledOnce(); expect(f.forward).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled(); expect(parse).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["advertised", "stream", "empty"])("rejects %s raw failure without downstream side effects", async kind => {
    const cancel = vi.fn();
    const f = kind === "stream" ? fixture(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_RAW_BYTES + 1)); }, cancel,
    })) : fixture(kind === "empty" ? "" : plainMime);
    if (kind === "advertised") f.message.rawSize = MAX_RAW_BYTES + 1;
    const parse = parseFixture(); await createEmailWorker(parse).email(f.message, f.env);
    expect(f.reject).toHaveBeenCalledOnce(); expect(f.order).toEqual([]); expect(parse).not.toHaveBeenCalled();
    if (kind === "stream") expect(cancel).toHaveBeenCalledOnce();
  });

  it("retains raw-only evidence and safe diagnostics when queueing fails, without falling back to API", async () => {
    const f = fixture(); const parse = parseFixture(); const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    f.send.mockRejectedValue(new Error("private queue body owner@example.invalid synthetic-secret-marker"));
    await createEmailWorker(parse).email(f.message, f.env);
    expect(f.objects.size).toBe(1); expect(f.forward).toHaveBeenCalledOnce(); expect(f.reject).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(logs.mock.calls)).toContain("inbound_raw_only_requires_recovery");
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(/private queue|owner@example|synthetic-secret-marker/);
  });

  it.each(["delivered", "failed", "not_configured"])("preserves earliest server receipt and %s forward outcome across repeated queue delivery", async status => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-08-30T12:00:00.000Z"));
    const f = fixture(); const parse = parseFixture();
    if (status === "failed") f.forward.mockRejectedValue(new Error("private forwarding failure"));
    if (status === "not_configured") f.env.HUMAN_FALLBACK_ADDRESS = "";
    f.message.headers.delete("message-id");
    const worker = createEmailWorker(parse); await worker.email(f.message, f.env);
    const original = structuredClone(f.queued[0]);
    expect(original.payload.messageId).toBe(stored(f).customMetadata.fallbackMessageId);
    expect(original.payload.messageId).toMatch(/^inbound-[0-9a-f-]{36}$/);
    expect(original.payload.receivedAt).toBe("2026-08-30T12:00:00.000Z");
    expect(original.payload.humanHandoff.status).toBe(status);
    vi.setSystemTime(new Date("2026-08-30T13:00:00.000Z")); f.env.INBOUND_DEFERRED_PARSE = "false";
    const first = await recover(f, worker); const second = await recover(f, worker);
    expect(first.ack).toHaveBeenCalledOnce(); expect(second.ack).toHaveBeenCalledOnce();
    expect(f.apiBodies[0]).toEqual(f.apiBodies[1]);
    expect(f.apiBodies[0]).toMatchObject({ messageId: original.payload.messageId, receivedAt: original.payload.receivedAt,
      humanHandoff: original.payload.humanHandoff, deliveryMode: "intake_only" });
    expect(f.apiBodies[0]).not.toHaveProperty("rawCapture"); expect(f.apiBodies[0]).not.toHaveProperty("sourceSha256");
    expect(f.apiBodies[0].capture).toMatchObject(original.payload.rawCapture);
    expect(f.put).toHaveBeenCalledOnce(); expect(f.forward).toHaveBeenCalledTimes(status === "not_configured" ? 0 : 1);
  });

  it.each([undefined, "false", true, "TRUE"])("does not read raw, parse, or invoke the API while its queue gate is %s", async flag => {
    const f = fixture(); const parse = parseFixture(); const worker = createEmailWorker(parse);
    await worker.email(f.message, f.env); f.env.INBOUND_API_ENABLED = flag;
    const message = await recover(f, worker);
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 300 }); expect(message.ack).not.toHaveBeenCalled();
    expect(f.get).not.toHaveBeenCalled(); expect(parse).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("continues recovering legacy v1 envelopes when deferred producers are enabled", async () => {
    const f = fixture(); f.env.INBOUND_DEFERRED_PARSE = "false"; f.env.INBOUND_API_ENABLED = "false";
    const parse = parseFixture(); const worker = createEmailWorker(parse); await worker.email(f.message, f.env);
    expect(f.queued[0].kind).toBe("support-intake-v1"); parse.mockClear();
    f.env.INBOUND_DEFERRED_PARSE = "true"; f.env.INBOUND_API_ENABLED = "true";
    const message = await recover(f, worker);
    expect(message.ack).toHaveBeenCalledOnce(); expect(parse).not.toHaveBeenCalled(); expect(f.get).not.toHaveBeenCalled();
    expect(f.apiBodies[0].deliveryMode).toBe("intake_only");
  });

  it.each(["messageId", "from", "to", "subject", "headers", "receivedAt"])("rejects valid-shaped queue %s tampering against the retained source digest", async field => {
    const f = fixture(); const parse = parseFixture(); const worker = createEmailWorker(parse);
    await worker.email(f.message, f.env); const p = f.queued[0].payload;
    if (field === "headers") p.headers = { "auto-submitted": "auto-generated" };
    else if (field === "receivedAt") p.receivedAt = new Date(Date.parse(p.receivedAt) - 1000).toISOString();
    else if (field === "from" || field === "to") p[field] = "different@example.invalid";
    else if (field === "messageId") p.messageId = "<different@example.invalid>";
    else p.subject = "Changed request";
    expectDenied(f, await recover(f, worker), parse);
  });

  it.each(["envelope_extra", "payload_extra", "capture_extra", "handoff_extra", "unauthorized_header", "noncanonical_header",
    "array_headers", "oversize_subject", "unsafe_key", "bad_hash", "fractional_size", "zero_size", "oversize_capture",
    "bad_expiry", "future_clock", "sender_date_clock", "bad_handoff"])("rejects malformed raw-reference contract: %s", async attack => {
    const f = fixture(); const parse = parseFixture(); const worker = createEmailWorker(parse); await worker.email(f.message, f.env);
    const e = f.queued[0]; const p = e.payload; const c = p.rawCapture;
    const mutate = (value: object, key: string, next: unknown) => Object.assign(value, { [key]: next });
    switch (attack) {
      case "envelope_extra": mutate(e, "endpoint", "https://unsafe.invalid"); break;
      case "payload_extra": mutate(p, "text", "unbound body"); break;
      case "capture_extra": mutate(c, "contentSha256", "0".repeat(64)); break;
      case "handoff_extra": mutate(p.humanHandoff, "reply", true); break;
      case "unauthorized_header": p.headers.authorization = "private"; break;
      case "noncanonical_header": p.headers["auto-submitted"] = "attacker-value"; break;
      case "array_headers": mutate(p, "headers", []); break;
      case "oversize_subject": p.subject = "é".repeat(16_384); break;
      case "unsafe_key": c.rawKey = "https://unsafe.invalid/raw.eml"; break;
      case "bad_hash": c.rawSha256 = "g".repeat(64); break;
      case "fractional_size": c.rawBytes = 1.5; break;
      case "zero_size": c.rawBytes = 0; break;
      case "oversize_capture": c.rawBytes = MAX_RAW_BYTES + 1; break;
      case "bad_expiry": c.expiresAt = new Date(Date.parse(c.expiresAt) + 1).toISOString(); break;
      case "future_clock": p.receivedAt = c.capturedAt = new Date(Date.now() + 10 * 60_000).toISOString();
        c.expiresAt = new Date(Date.parse(c.capturedAt) + 72 * 3600_000).toISOString(); break;
      case "sender_date_clock": p.receivedAt = "Sun, 30 Aug 2026 12:00:00 GMT"; break;
      case "bad_handoff": p.humanHandoff = { status: "delivered", observedAt: p.receivedAt, errorCode: "forward_failed" }; break;
    }
    expectDenied(f, await recover(f, worker), parse);
  });

  it.each(["rawSha256", "capturedAt", "expiresAt", "receivedAt", "envelopeFrom", "envelopeTo", "fallbackMessageId", "sourceSha256"])("rejects mismatched R2 %s metadata before parsing", async key => {
    const f = fixture(); const parse = parseFixture(); const worker = createEmailWorker(parse); await worker.email(f.message, f.env);
    stored(f).customMetadata[key] = "mismatch";
    expectDenied(f, await recover(f, worker), parse);
  });

  it.each(["missing", "get_error", "size", "actual_bytes", "short_download", "expired", "missing_metadata"])("does not trust unusable or corrupted raw storage: %s", async attack => {
    const f = fixture(); const parse = parseFixture(); const worker = createEmailWorker(parse); await worker.email(f.message, f.env);
    if (attack === "missing") f.objects.clear();
    if (attack === "get_error") f.get.mockRejectedValue(new Error("private R2 detail"));
    if (attack === "size") stored(f).size += 1;
    if (attack === "actual_bytes") stored(f).bytes[0] ^= 1;
    if (attack === "short_download") stored(f).bytes = stored(f).bytes.slice(0, -1);
    if (attack === "missing_metadata") stored(f).customMetadata = {};
    if (attack === "expired") { vi.useFakeTimers(); vi.setSystemTime(new Date(f.queued[0].payload.rawCapture.expiresAt)); }
    expectDenied(f, await recover(f, worker), parse);
  });

  it("bounds downloaded bytes even when the R2 object advertises the expected small size", async () => {
    const f = fixture(); const parse = parseFixture(); const worker = createEmailWorker(parse); await worker.email(f.message, f.env);
    const object = stored(f); const cancel = vi.fn();
    f.get.mockResolvedValue({ key: f.queued[0].payload.rawCapture.rawKey, size: object.size, customMetadata: object.customMetadata,
      body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(MAX_RAW_BYTES + 1)); }, cancel }) });
    expectDenied(f, await recover(f, worker), parse); expect(cancel).toHaveBeenCalledOnce();
  });

  it("retains a deterministic human-review record when deferred MIME parsing fails", async () => {
    const f = fixture(); const parse = vi.fn(async () => { throw new Error("private MIME details"); });
    const logs = vi.spyOn(console, "log").mockImplementation(() => {}); const worker = createEmailWorker(parse);
    await worker.email(f.message, f.env); expect(parse).not.toHaveBeenCalled();
    const first = await recover(f, worker); const second = await recover(f, worker);
    expect(first.ack).toHaveBeenCalledOnce(); expect(second.ack).toHaveBeenCalledOnce();
    expect(f.apiBodies[0].capture).toMatchObject({ textTruncated: true, htmlTruncated: true,
      contentSha256: hash(`support-unparsed-v1:${f.queued[0].payload.rawCapture.rawSha256}`) });
    expect(f.apiBodies[0]).toEqual(f.apiBodies[1]); expect(f.apiBodies[0].deliveryMode).toBe("intake_only");
    expect(JSON.stringify(logs.mock.calls)).not.toContain("private MIME details");
  });

  it("keeps the existing full-content identity and attachment semantics across v1 and v2", async () => {
    const a = fixture(attachmentMime()); a.env.INBOUND_DEFERRED_PARSE = "false";
    await productionWorker.email(a.message, a.env); const legacy = a.apiBodies[0];
    const b = fixture(attachmentMime()); await productionWorker.email(b.message, b.env); await recover(b, productionWorker);
    const c = fixture(attachmentMime("ZGlmZmVyZW50")); await productionWorker.email(c.message, c.env); await recover(c, productionWorker);
    expect(b.apiBodies[0].capture.contentSha256).toBe(legacy.capture.contentSha256);
    expect(b.apiBodies[0].text).toBe(c.apiBodies[0].text);
    expect(b.apiBodies[0].capture.contentSha256).not.toBe(c.apiBodies[0].capture.contentSha256);
    expect(JSON.stringify(b.queued)).not.toContain("c3ludGhldGlj");
    expect(Object.keys(b.apiBodies[0].capture)).toHaveLength(8);
  });

  it("hashes real content beyond a bounded preview and never splits a surrogate pair", async () => {
    const largeMime = (tail: string) => ["From: owner@example.invalid", "To: support@example.invalid",
      "Subject: Synthetic deferred request", "MIME-Version: 1.0", 'Content-Type: multipart/alternative; boundary="large-body"',
      "", "--large-body", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "",
      "a".repeat(4095) + "😀" + tail, "--large-body", "Content-Type: text/html; charset=UTF-8", "",
      "h".repeat(5000), "--large-body--", ""].join("\r\n");
    const a = fixture(largeMime("tail-one")); await productionWorker.email(a.message, a.env); await recover(a, productionWorker);
    const b = fixture(largeMime("tail-two")); await productionWorker.email(b.message, b.env); await recover(b, productionWorker);
    expect(a.apiBodies[0].text).toBe("a".repeat(4095)); expect(a.apiBodies[0].html).toHaveLength(4096);
    expect(a.apiBodies[0].capture).toMatchObject({ textTruncated: true, htmlTruncated: true });
    expect(a.apiBodies[0].text).toBe(b.apiBodies[0].text);
    expect(a.apiBodies[0].capture.contentSha256).not.toBe(b.apiBodies[0].capture.contentSha256);
  });

  it("rechecks capture expiry after parsing and never sends expired data to the API", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-08-30T12:00:00.000Z"));
    const f = fixture();
    const parse = vi.fn(async () => { vi.setSystemTime(new Date(f.queued[0].payload.rawCapture.expiresAt)); return { text: "Synthetic body" }; });
    const worker = createEmailWorker(parse); await worker.email(f.message, f.env);
    const message = await recover(f, worker);
    expect(parse).toHaveBeenCalledOnce(); expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(message.ack).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("isolates an invalid queue item so that the next valid item can still be durably acknowledged", async () => {
    const f = fixture(); const parse = parseFixture(); const worker = createEmailWorker(parse); await worker.email(f.message, f.env);
    const invalid = queuedMessage({ kind: "support-raw-v2", payload: null }); const valid = queuedMessage(f.queued[0]);
    await worker.queue({ messages: [invalid, valid] }, f.env);
    expect(invalid.retry).toHaveBeenCalledOnce(); expect(invalid.ack).not.toHaveBeenCalled();
    expect(valid.ack).toHaveBeenCalledOnce(); expect(valid.retry).not.toHaveBeenCalled();
    expect(parse).toHaveBeenCalledOnce(); expect(f.fetchImpl).toHaveBeenCalledOnce();
  });

  it.each(["false", "missing_mode", "wrong_mode", "wrong_id", "missing_digest", "wrong_digest", "http_failure", "invalid_json", "oversize_response"])("never acknowledges a non-matching durable API receipt: %s", async failure => {
    const f = fixture(); await productionWorker.email(f.message, f.env);
    f.fetchImpl.mockImplementation(async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as ApiPayload;
      const receipt: Record<string, unknown> = { durableIntake: true, deliveryMode: "intake_only", messageId: payload.messageId,
        captureContentSha256: payload.capture.contentSha256 };
      if (failure === "false") receipt.durableIntake = false;
      if (failure === "missing_mode") delete receipt.deliveryMode;
      if (failure === "wrong_mode") receipt.deliveryMode = "auto_reply";
      if (failure === "wrong_id") receipt.messageId = "different";
      if (failure === "missing_digest") delete receipt.captureContentSha256;
      if (failure === "wrong_digest") receipt.captureContentSha256 = "0".repeat(64);
      if (failure === "invalid_json") return new Response("not JSON");
      if (failure === "oversize_response") return new Response("x".repeat(8193));
      return json(receipt, failure === "http_failure" ? 503 : 200);
    });
    const message = await recover(f, productionWorker);
    expect(message.ack).not.toHaveBeenCalled(); expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(f.forward).toHaveBeenCalledOnce(); expect(f.put).toHaveBeenCalledOnce();
  });

  it("delivers repeated real attachment payloads through the actual intake-only route without AI, mail, or analytics", async () => {
    const f = fixture(attachmentMime()); f.message.headers.set("Auto-Submitted", "auto-replied");
    f.message.headers.set("List-ID", "private-list-id"); f.message.headers.set("Authorization", "private-header");
    await productionWorker.email(f.message, f.env);
    const complete = vi.fn(); const send = vi.fn(); const record = vi.fn(); const received: unknown[] = [];
    const rpc = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)); received.push(body.p_payload);
      expect(body.p_claim_reply).toBe(false);
      expect(body.p_payload.headers).toEqual({ "auto-submitted": "auto-generated", "list-id": "present" });
      expect(body.p_payload).not.toHaveProperty("rawCapture"); expect(body.p_payload).not.toHaveProperty("sourceSha256");
      return json([{ inbound_id: "synthetic-row", reply_status: "received", reply_claimed: false,
        human_handoff_status: "delivered", human_review_required: true,
        first_received_at: body.p_payload.receivedAt, capture_content_sha256: body.p_payload.capture.contentSha256 }]);
    });
    const app = express(); app.use(express.json());
    app.use(createInboundEmailRouter({ sharedSecret: "synthetic-secret-marker", supabaseUrl: "https://synthetic-db.invalid",
      supabaseServiceRoleKey: "synthetic-marker", fetchImpl: rpc,
      anthropic: { isConfigured: () => true, model: () => "synthetic", complete },
      mailer: { isConfigured: () => true, send }, analytics: { isConfigured: () => true, record } }));
    f.fetchImpl.mockImplementation(async (_url, init) => {
      const result = await request(app).post("/v1/inbound/email").set("x-inbound-secret", "synthetic-secret-marker")
        .send(JSON.parse(String(init?.body)));
      expect(result.status).toBe(200); return json(result.body, result.status);
    });
    const first = await recover(f, productionWorker); const second = await recover(f, productionWorker);
    expect(first.ack).toHaveBeenCalledOnce(); expect(second.ack).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledTimes(2); expect(received[0]).toEqual(received[1]);
    expect(complete).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled(); expect(record).not.toHaveBeenCalled();
    expect(f.forward).toHaveBeenCalledOnce(); expect(f.put).toHaveBeenCalledOnce();
  });
});
