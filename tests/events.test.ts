import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import { createTestAdapter } from "./helpers.js";

function testApp(records: AnalyticsEvent[]) {
  return createApp({
    apiKeys: ["test-key"],
    adapter: createTestAdapter(),
    analytics: {
      isConfigured: () => true,
      record: (event) => {
        records.push(event);
      },
    },
  });
}

describe("landing-page events route", () => {
  it("records an allowlisted experiment event with its variant", async () => {
    const records: AnalyticsEvent[] = [];
    const response = await request(testApp(records))
      .post("/v1/events")
      .send({
        name: "lp_cta_click",
        variant: "b",
        where: "hero",
        headline: "Stop integrating social APIs one by one.",
        attribution: {
          utm_source: "openai",
          utm_campaign: "builder_launch",
          oppref: "gAAAAAb123",
          ignored: "drop-me",
        },
      })
      .expect(202);

    expect(response.body).toEqual({ ok: true });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      eventType: "lp_cta_click",
      properties: {
        variant: "b",
        where: "hero",
        headline: "Stop integrating social APIs one by one.",
        attribution: {
          utm_source: "openai",
          utm_campaign: "builder_launch",
          oppref: "gAAAAAb123",
        },
      },
    });
  });

  it("drops events that are not on the allowlist without recording", async () => {
    const records: AnalyticsEvent[] = [];
    const response = await request(testApp(records))
      .post("/v1/events")
      .send({ name: "arbitrary_event", variant: "a" })
      .expect(202);

    expect(response.body).toEqual({ ok: true });
    expect(records).toHaveLength(0);
  });

  it("falls back to an 'unknown' variant when the value is malformed", async () => {
    const records: AnalyticsEvent[] = [];
    await request(testApp(records))
      .post("/v1/events")
      .send({ name: "lp_view", variant: "../../etc/passwd" })
      .expect(202);

    expect(records).toHaveLength(1);
    expect(records[0]?.properties).toMatchObject({ variant: "unknown" });
  });

  it("records campaign-safe signup funnel events without customer data", async () => {
    const records: AnalyticsEvent[] = [];
    await request(testApp(records))
      .post("/v1/events")
      .send({
        name: "signup_checkout_click",
        variant: "signup-v1",
        path: "/signup",
        plan: "builder",
        promotion: "RIDEORDIE",
        customerEmail: "must-not-be-recorded@example.com",
        attribution: {
          ref: "rod1",
          landing_path: "/signup",
        },
      })
      .expect(202);

    expect(records).toEqual([
      {
        eventType: "signup_checkout_click",
        properties: {
          variant: "signup-v1",
          path: "/signup",
          plan: "builder",
          promotion: "RIDEORDIE",
          attribution: {
            ref: "rod1",
            landing_path: "/signup",
          },
        },
      },
    ]);
    expect(records[0]?.properties).not.toHaveProperty("customerEmail");
  });

  it("repairs a missing ref on the exact reviewed OpenAI Ride or Die event", async () => {
    const records: AnalyticsEvent[] = [];
    await request(testApp(records))
      .post("/v1/events")
      .send({
        name: "signup_view",
        variant: "signup-v1",
        path: "/signup",
        plan: "builder",
        promotion: "RIDEORDIE",
        attribution: {
          utm_source: "openai",
          utm_medium: "cpc",
          utm_campaign: "ride_or_die_pilot",
          utm_content: "one_call_receipts",
          oppref: "gAAAAAb123",
        },
      })
      .expect(202);

    expect(records[0]?.properties).toMatchObject({
      attribution: {
        ref: "rod1",
      },
    });
  });

  it("drops malformed signup plan and promotion fields", async () => {
    const records: AnalyticsEvent[] = [];
    await request(testApp(records))
      .post("/v1/events")
      .send({
        name: "signup_view",
        variant: "signup-v1",
        plan: "enterprise",
        promotion: "../../secret",
      })
      .expect(202);

    expect(records).toHaveLength(1);
    expect(records[0]?.properties).toEqual({ variant: "signup-v1" });
  });
});
