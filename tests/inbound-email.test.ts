import express from "express";
import request from "supertest";
import { describe, it, expect, vi } from "vitest";
import { PUBLIC_PLAN_SUMMARY } from "../src/lib/public-plan-copy.js";
import { createInboundEmailRouter } from "../src/routes/inbound-email.js";
import type {
  AnthropicClient,
  AnthropicCompletionRequest,
} from "../src/lib/anthropic.js";
import type { Analytics, AnalyticsEvent } from "../src/lib/analytics.js";
import type { Mailer, SendEmailRequest } from "../src/lib/mailer.js";

const okAnthropic: AnthropicClient = {
  isConfigured: () => true,
  model: () => "claude-haiku-4-5-20251001",
  complete: async () => ({
    text: "Thanks for reaching out! — The Social Fanout team",
    model: "claude-haiku-4-5-20251001",
    stopReason: "end_turn",
    usage: { inputTokens: 11, outputTokens: 22 },
  }),
};

function capturingAnthropic(
  captured: AnthropicCompletionRequest[],
): AnthropicClient {
  return {
    isConfigured: () => true,
    model: () => "claude-haiku-4-5-20251001",
    complete: async (req) => {
      captured.push(req);
      return {
        text: "ok",
        model: "claude-haiku-4-5-20251001",
        stopReason: "end_turn",
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
}

function recordingAnalytics(events: AnalyticsEvent[]): Analytics {
  return {
    isConfigured: () => true,
    record: (event) => {
      events.push(event);
    },
  };
}

function recordingMailer(sent: SendEmailRequest[]): Mailer {
  return {
    isConfigured: () => true,
    send: async (msg) => {
      sent.push(msg);
      return { id: "email_test" };
    },
  };
}

function intakeRow(overrides: Record<string, unknown> = {}) {
  return { inbound_id: "row-synthetic", reply_status: "processing", reply_claimed: true,
    human_handoff_status: "delivered", human_review_required: true,
    first_received_at: "2026-08-29T00:00:00Z", ...overrides };
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function appWith(
  options: Parameters<typeof createInboundEmailRouter>[0],
  injectWorkerReceipt = true,
): express.Express {
  const app = express();
  app.use(express.json());
  if (injectWorkerReceipt) app.use((req, _res, next) => {
    const timestamp = new Date().toISOString();
    req.body.receivedAt ??= timestamp;
    req.body.humanHandoff ??= { status: "delivered", observedAt: timestamp, errorCode: null };
    next();
  });
  app.use(createInboundEmailRouter({
    supabaseUrl: "https://synthetic-database.invalid", supabaseServiceRoleKey: "synthetic-marker",
    fetchImpl: async url => String(url).includes("rpc/record_inbound_email_intake") ? json([intakeRow()]) : json([]),
    ...options,
  }));
  return app;
}

describe("inbound email route", () => {
  const captureNow = new Date("2026-08-30T12:00:00.000Z");
  const rawCapture = {
    rawKey: "inbound/11111111-1111-4111-8111-111111111111.eml",
    rawSha256: "a".repeat(64), contentSha256: "b".repeat(64), rawBytes: 1234,
    capturedAt: "2026-08-30T11:00:01.000Z", expiresAt: "2026-09-02T11:00:01.000Z",
    textTruncated: true, htmlTruncated: false,
  };
  const capturedPayload = {
    deliveryMode: "intake_only", messageId: "captured@example.invalid",
    from: "sender@example.invalid", to: "support@example.invalid", text: "Excerpt",
    receivedAt: "2026-08-30T11:00:00.000Z",
    humanHandoff: { status: "failed", observedAt: "2026-08-30T11:00:02.000Z", errorCode: "forward_failed" },
    capture: rawCapture,
  };

  it("acknowledges a private capture only when the database returns its full-content digest", async () => {
    const calls: Record<string, unknown>[] = [];
    const response = await request(appWith({ sharedSecret: "s3cret", now: () => captureNow,
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)));
        return json([intakeRow({ reply_claimed: false, capture_content_sha256: rawCapture.contentSha256 })]);
      },
    })).post("/v1/inbound/email").set("x-inbound-secret", "s3cret").send(capturedPayload).expect(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ p_payload: { capture: rawCapture }, p_claim_reply: false });
    expect(response.body).toMatchObject({ durableIntake: true, deliveryMode: "intake_only", captureContentSha256: rawCapture.contentSha256 });
    expect(JSON.stringify(response.body)).not.toContain(rawCapture.rawKey);
  });

  it("fails closed when an old or incompatible database ignores the capture receipt", async () => {
    const res = await request(appWith({ sharedSecret: "s3cret", now: () => captureNow }))
      .post("/v1/inbound/email").set("x-inbound-secret", "s3cret").send(capturedPayload).expect(503);
    expect(res.body).toMatchObject({ durableIntake: false, replied: false });
  });

  it.each([
    { rawKey: "https://example.invalid/private.eml" },
    { rawKey: "inbound/../secret.eml" },
    { rawSha256: "not-a-digest" },
    { rawBytes: 1.5 },
    { textTruncated: "true" },
    { expiresAt: "2026-09-03T11:00:01.000Z" },
    { capturedAt: "2026-08-30T13:00:01.000Z", expiresAt: "2026-09-02T13:00:01.000Z" },
    { capturedAt: "2026-08-26T11:00:01.000Z", expiresAt: "2026-08-29T11:00:01.000Z" },
    { unexpectedSecret: "must-not-be-persisted" },
  ])("rejects invalid capture metadata before database access (%j)", async invalid => {
    const fetchImpl = vi.fn();
    const res = await request(appWith({ sharedSecret: "s3cret", now: () => captureNow, fetchImpl }))
      .post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ ...capturedPayload, capture: { ...rawCapture, ...invalid } }).expect(400);
    expect(res.body.error.code).toBe("invalid_raw_capture");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("will not generate a reply from a captured excerpt", async () => {
    const fetchImpl = vi.fn();
    const { deliveryMode: _mode, ...payload } = capturedPayload;
    const res = await request(appWith({ sharedSecret: "s3cret", now: () => captureNow, fetchImpl }))
      .post("/v1/inbound/email").set("x-inbound-secret", "s3cret").send(payload).expect(400);
    expect(res.body.error.code).toBe("excerpt_requires_intake_only");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("intake-only retry merges the original receipt without claiming or sending a reply", async () => {
    const captured: AnthropicCompletionRequest[] = [];
    const sent: SendEmailRequest[] = [];
    const events: AnalyticsEvent[] = [];
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const app = appWith({
      sharedSecret: "s3cret",
      anthropic: capturingAnthropic(captured), mailer: recordingMailer(sent),
      analytics: recordingAnalytics(events),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        // Even a stale/unexpected claimed flag must never trigger a retry reply.
        return json([intakeRow({ reply_status: "processing", reply_claimed: true })]);
      },
    });
    const payload = {
      deliveryMode: "intake_only", messageId: "stable-retry@example.invalid",
      from: "sender@example.invalid", to: "support@example.invalid", text: "Please review",
      receivedAt: "2026-08-29T00:00:00Z",
      humanHandoff: { status: "failed", observedAt: "2026-08-29T00:00:01Z", errorCode: "forward_failed" },
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await request(app).post("/v1/inbound/email")
        .set("x-inbound-secret", "s3cret").send(payload).expect(200);
      expect(result.body).toMatchObject({ status: "recorded", durableIntake: true, replied: false });
    }
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toContain("/rpc/record_inbound_email_intake");
      expect(call.body).toMatchObject({
        p_message_id: payload.messageId, p_claim_reply: false,
        p_first_received_at: "2026-08-29T00:00:00.000Z", p_handoff_status: "failed",
      });
    }
    expect(captured).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("does not acknowledge durable intake-only delivery when the database fails", async () => {
    const sent: SendEmailRequest[] = [];
    const res = await request(appWith({ sharedSecret: "s3cret", mailer: recordingMailer(sent),
      fetchImpl: async () => { throw new Error("synthetic unavailable"); },
    })).post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ deliveryMode: "intake_only", messageId: "retry@example.invalid",
        from: "sender@example.invalid", to: "support@example.invalid", text: "Review" })
      .expect(202);
    expect(res.body).toMatchObject({ durableIntake: false, replied: false, status: "forwarded" });
    expect(sent).toHaveLength(0);
  });

  it.each([undefined, "", 42])("requires a stable message ID for intake-only delivery (%s)", async messageId => {
    const fetchImpl = vi.fn();
    const res = await request(appWith({ sharedSecret: "s3cret", fetchImpl }))
      .post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ deliveryMode: "intake_only", messageId, from: "sender@example.invalid", to: "support@example.invalid" })
      .expect(400);
    expect(res.body.error.code).toBe("missing_retry_message_id");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects unknown delivery modes before side effects", async () => {
    const fetchImpl = vi.fn();
    const res = await request(appWith({ sharedSecret: "s3cret", fetchImpl }))
      .post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ deliveryMode: "replay_reply", from: "sender@example.invalid", to: "support@example.invalid" })
      .expect(400);
    expect(res.body.error.code).toBe("invalid_delivery_mode");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("503 when the shared secret is not configured", async () => {
    await request(appWith({}))
      .post("/v1/inbound/email")
      .send({ from: "a@b.com", to: "hello@socialfanout.com" })
      .expect(503);
  });

  it("401 on a missing/wrong secret", async () => {
    await request(appWith({ sharedSecret: "s3cret" }))
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "nope")
      .send({ from: "a@b.com", to: "hello@socialfanout.com" })
      .expect(401);
  });

  it("202 received-not-replied when AI/mailer are not configured", async () => {
    const res = await request(appWith({ sharedSecret: "s3cret" }))
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({ from: "a@b.com", to: "hello@socialfanout.com", text: "hi" })
      .expect(202);
    expect(res.body).toMatchObject({ replied: false });
  });

  it("200 replied and sends a reply when configured", async () => {
    const sent: SendEmailRequest[] = [];
    const app = appWith({
      sharedSecret: "s3cret",
      anthropic: okAnthropic,
      mailer: recordingMailer(sent),
    });
    const res = await request(app)
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({
        from: "user@example.com",
        to: "hello@socialfanout.com",
        subject: "Question",
        text: "How do I publish?",
      })
      .expect(200);
    expect(res.body).toMatchObject({ replied: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["user@example.com"]);
    expect(sent[0].subject).toBe("Re: Question");
  });

  it("returns a clean 502 (never throws) when the AI call fails", async () => {
    const failingAnthropic: AnthropicClient = {
      isConfigured: () => true,
      model: () => "x",
      complete: async () => {
        throw new Error("Anthropic completion failed: 404 model not found");
      },
    };
    const res = await request(
      appWith({
        sharedSecret: "s3cret",
        anthropic: failingAnthropic,
        mailer: recordingMailer([]),
      }),
    )
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({ from: "u@e.com", to: "hello@socialfanout.com", text: "hi" })
      .expect(502);
    expect(res.body.error.code).toBe("ai_reply_failed");
  });

  it("fails closed without forwarding evidence when durable intake fails", async () => {
    const sent: SendEmailRequest[] = [];
    const app = appWith({
      sharedSecret: "s3cret",
      anthropic: okAnthropic,
      mailer: recordingMailer(sent),
      supabaseUrl: "https://proj.supabase.co",
      supabaseServiceRoleKey: "svc",
      // No automatic reply or acceptance claim survives failure of both paths.
      fetchImpl: async () => {
        throw new Error("supabase unreachable");
      },
    });
    const res = await request(app)
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({ from: "u@e.com", to: "hello@socialfanout.com", text: "hi",
        receivedAt: new Date().toISOString(), humanHandoff: {
          status: "failed", observedAt: new Date().toISOString(), errorCode: "forward_failed",
        } })
      .expect(503);
    expect(res.body).toMatchObject({ replied: false, durableIntake: false, status: "intake_unavailable" });
    expect(sent).toHaveLength(0);
  });

  it("skips automated/bulk mail (no reply, no spend)", async () => {
    const sent: SendEmailRequest[] = [];
    const res = await request(
      appWith({
        sharedSecret: "s3cret",
        anthropic: okAnthropic,
        mailer: recordingMailer(sent),
      }),
    )
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({
        from: "newsletter@example.com",
        to: "hello@socialfanout.com",
        text: "weekly digest",
        headers: { "Auto-Submitted": "auto-replied" },
      })
      .expect(202);
    expect(res.body).toMatchObject({
      replied: false,
      reason: "auto_submitted",
    });
    expect(sent).toHaveLength(0);
  });

  it("skips no-reply senders", async () => {
    const sent: SendEmailRequest[] = [];
    const res = await request(
      appWith({
        sharedSecret: "s3cret",
        anthropic: okAnthropic,
        mailer: recordingMailer(sent),
      }),
    )
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({
        from: "no-reply@example.com",
        to: "hello@socialfanout.com",
        text: "hi",
      })
      .expect(202);
    expect(res.body.reason).toBe("no_reply_sender");
    expect(sent).toHaveLength(0);
  });

  it("truncates an oversized body before calling Claude", async () => {
    const captured: AnthropicCompletionRequest[] = [];
    await request(
      appWith({
        sharedSecret: "s3cret",
        anthropic: capturingAnthropic(captured),
        mailer: recordingMailer([]),
      }),
    )
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({
        from: "user@example.com",
        to: "hello@socialfanout.com",
        text: "x".repeat(20_000),
      })
      .expect(200);
    expect(captured).toHaveLength(1);
    const content = captured[0].messages[0].content;
    expect(content).toContain("[truncated]");
    expect(content.length).toBeLessThan(9_000);
  });

  it("caps replies per sender within the hour", async () => {
    const sent: SendEmailRequest[] = [];
    const fetchImpl = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes("rpc/record_inbound_email_intake")) return json([intakeRow()]);
      if (u.includes("status=eq.replied")) {
        return new Response(
          JSON.stringify(
            Array.from({ length: 10 }, (_, i) => ({ id: `r${i}` })),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const res = await request(
      appWith({
        sharedSecret: "s3cret",
        anthropic: okAnthropic,
        mailer: recordingMailer(sent),
        supabaseUrl: "https://proj.supabase.co",
        supabaseServiceRoleKey: "svc",
        fetchImpl,
      }),
    )
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({
        from: "spammer@example.com",
        to: "hello@socialfanout.com",
        text: "hi",
      })
      .expect(202);
    expect(res.body.reason).toBe("rate_capped");
    expect(sent).toHaveLength(0);
  });

  it("records token usage on the reply event", async () => {
    const events: AnalyticsEvent[] = [];
    await request(
      appWith({
        sharedSecret: "s3cret",
        anthropic: okAnthropic,
        mailer: recordingMailer([]),
        analytics: recordingAnalytics(events),
      }),
    )
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({ from: "user@example.com", to: "hello@socialfanout.com", text: "hi" })
      .expect(200);
    const replied = events.find((e) => e.eventType === "email_replied");
    expect(replied?.properties).toMatchObject({
      inputTokens: 11,
      outputTokens: 22,
    });
  });

  it("replays prior thread turns into the Claude messages", async () => {
    const captured: AnthropicCompletionRequest[] = [];
    const priorRow = {
      subject: "Re: Billing question",
      body_text: "How much is the Pro plan?",
      ai_reply_body: "Pro is $49/mo. — The Social Fanout team",
      received_at: "2026-06-01T00:00:00Z",
    };
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const fetchImpl = (async (
      url: string | URL,
      init?: { method?: string },
    ) => {
      const u = String(url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && u.includes("message_id=eq")) return json([]); // dedup
      if (method === "GET" && u.includes("ai_reply_sent_at=gte")) return json([]); // rate cap
      if (method === "GET" && u.includes("body_text")) return json([priorRow]); // thread
      if (method === "POST") return json([intakeRow()]); // atomic intake
      return json([]); // markReplied PATCH
    }) as unknown as typeof fetch;

    await request(
      appWith({
        sharedSecret: "s3cret",
        anthropic: capturingAnthropic(captured),
        mailer: recordingMailer([]),
        supabaseUrl: "https://proj.supabase.co",
        supabaseServiceRoleKey: "svc",
        fetchImpl,
      }),
    )
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({
        from: "user@example.com",
        to: "hello@socialfanout.com",
        subject: "RE: Billing question",
        text: "And what about the Builder plan?",
      })
      .expect(200);

    expect(captured).toHaveLength(1);
    const msgs = captured[0].messages;
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(msgs[0].content).toContain("How much is the Pro plan?");
    expect(msgs[1].content).toContain("Pro is $49/mo");
    expect(msgs[2].content).toContain("And what about the Builder plan?");
  });

  it("offers the lookup_help tool to Claude when drafting", async () => {
    const captured: AnthropicCompletionRequest[] = [];
    await request(
      appWith({
        sharedSecret: "s3cret",
        anthropic: capturingAnthropic(captured),
        mailer: recordingMailer([]),
      }),
    )
      .post("/v1/inbound/email")
      .set("x-inbound-secret", "s3cret")
      .send({
        from: "user@example.com",
        to: "hello@socialfanout.com",
        text: "how much is pro?",
      })
      .expect(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].tools?.map((t) => t.name)).toContain("lookup_help");
    expect(captured[0].system).toContain(PUBLIC_PLAN_SUMMARY);
    expect(captured[0].system).not.toMatch(/\$49|\$19|100 publishes\/mo|10k\/mo/);
  });

  it.each(["failed", "not_configured", "unknown"])("records %s handoff without allowing model staffing promises", async status => {
    const sent: SendEmailRequest[] = [];
    const complete = vi.fn(async () => { throw new Error("Model must not run"); });
    const calls: Record<string, unknown>[] = [];
    const timestamp = new Date().toISOString();
    const app = appWith({ sharedSecret: "s3cret", mailer: recordingMailer(sent),
      anthropic: { ...okAnthropic, complete },
      fetchImpl: async (url, init) => {
        if (String(url).includes("rpc/record_inbound_email_intake")) {
          calls.push(JSON.parse(String(init?.body)));
          return json([intakeRow({ human_handoff_status: status })]);
        }
        return json([]);
      },
    }, false);
    const res = await request(app).post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ from: "owner@example.invalid", to: "support@example.invalid", text: "Delete my YouTube data",
        ...(status === "unknown" ? {} : { receivedAt: timestamp, humanHandoff: {
          status, observedAt: timestamp, errorCode: status === "failed" ? "forward_failed" : "fallback_not_configured",
        } }),
      }).expect(200);
    expect(res.body).toMatchObject({ replied: true, durableIntake: true, humanHandoffStatus: status, humanReviewRequired: true });
    expect(calls[0].p_handoff_status).toBe(status);
    if (status === "unknown") expect(calls[0].p_first_received_at).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    expect(sent[0].text).toContain("recorded for human review");
    expect(sent[0].text).not.toMatch(/will follow|assigned|shortly/i);
  });

  it("reports only forwarding when storage fails, without any model or mail attempt", async () => {
    const sent: SendEmailRequest[] = [];
    const complete = vi.fn(okAnthropic.complete);
    const res = await request(appWith({ sharedSecret: "s3cret", mailer: recordingMailer(sent),
      anthropic: { ...okAnthropic, complete }, fetchImpl: async () => new Response("private failure body", { status: 503 }),
    })).post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ from: "owner@example.invalid", to: "support@example.invalid", text: "Delete my data" }).expect(202);
    expect(res.body).toMatchObject({ status: "forwarded", durableIntake: false, replied: false, humanHandoffStatus: "delivered" });
    expect(res.body).not.toHaveProperty("humanReviewRequired");
    expect(complete).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(JSON.stringify(res.body)).not.toContain("private failure body");
  });

  it("does not claim receipt when neither persistence nor handoff is configured", async () => {
    const sent: SendEmailRequest[] = [];
    await request(appWith({ sharedSecret: "s3cret", supabaseUrl: undefined,
      supabaseServiceRoleKey: undefined, mailer: recordingMailer(sent) }, false))
      .post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ from: "owner@example.invalid", to: "support@example.invalid", text: "Delete my data" }).expect(503);
    expect(sent).toHaveLength(0);
  });

  it("merges duplicate handoff metadata before returning reply dedup", async () => {
    const sent: SendEmailRequest[] = [];
    const calls: Record<string, unknown>[] = [];
    const first = new Date(Date.now() - 3600_000).toISOString();
    const observed = new Date().toISOString();
    const app = appWith({ sharedSecret: "s3cret", mailer: recordingMailer(sent), anthropic: okAnthropic,
      fetchImpl: async (url, init) => {
        expect(String(url)).toContain("rpc/record_inbound_email_intake");
        calls.push(JSON.parse(String(init?.body)));
        return json([intakeRow({ reply_status: "replied", reply_claimed: false })]);
      },
    }, false);
    const res = await request(app).post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ messageId: "synthetic-stable-message", from: "owner@example.invalid", to: "support@example.invalid",
        receivedAt: first, humanHandoff: { status: "delivered", observedAt: observed, errorCode: null } }).expect(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ p_message_id: "synthetic-stable-message", p_first_received_at: first,
      p_handoff_status: "delivered", p_handoff_observed_at: observed });
    expect(res.body).toMatchObject({ dedup: true, status: "replied", humanHandoffStatus: "delivered", durableIntake: true });
    expect(sent).toHaveLength(0);
  });

  it.each(["future", "malformed", "reverse", "private_error"])("rejects %s worker metadata before storing or replying", async variant => {
    const current = new Date().toISOString();
    const fetchImpl = vi.fn(async () => json([intakeRow()]));
    const sent: SendEmailRequest[] = [];
    await request(appWith({ sharedSecret: "s3cret", fetchImpl, mailer: recordingMailer(sent) }, false))
      .post("/v1/inbound/email").set("x-inbound-secret", "s3cret")
      .send({ from: "owner@example.invalid", to: "support@example.invalid",
        receivedAt: variant === "malformed" ? "not-a-date" : current,
        humanHandoff: { status: "failed", errorCode: variant === "private_error" ? "private@example.invalid" : "forward_failed",
          observedAt: variant === "future" ? new Date(Date.now() + 3600_000).toISOString()
            : variant === "reverse" ? new Date(Date.now() - 3600_000).toISOString() : current },
      }).expect(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });
});
