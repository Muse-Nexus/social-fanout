import { readFileSync } from "node:fs";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import { createTestAdapter } from "./helpers.js";

const startHtml = readFileSync(new URL("../public/start.html", import.meta.url), "utf8");
const dashboardHtml = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");

function testApp(records: AnalyticsEvent[] = []) {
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

describe("legacy trial links", () => {
  it("redirects straight into protected Publishing setup", async () => {
    const app = testApp();
    expect((await request(app).get("/start").expect(302)).headers.location).toBe("/dashboard/setup");
    expect((await request(app).get("/start.html").expect(308)).headers.location).toBe("/dashboard/setup");
    expect(startHtml).not.toContain("Where do you post?");
  });
});

describe("/start funnel events", () => {
  it("records each allowlisted /start event with bounded network, method and count", async () => {
    const records: AnalyticsEvent[] = [];
    const app = testApp(records);
    await request(app)
      .post("/v1/events")
      .send({ name: "start_network_pick", variant: "start-v1", network: "linkedin_pages", count: 3 })
      .expect(202);
    await request(app)
      .post("/v1/events")
      .send({ name: "start_account_submit", variant: "start-v1", method: "google" })
      .expect(202);
    for (const name of ["start_view", "start_compose", "start_connect_click"]) {
      await request(app).post("/v1/events").send({ name, variant: "start-v1" }).expect(202);
    }

    expect(records.map((r) => r.eventType)).toEqual([
      "start_network_pick",
      "start_account_submit",
      "start_view",
      "start_compose",
      "start_connect_click",
    ]);
    expect(records[0].properties).toMatchObject({ network: "linkedin_pages", count: 3 });
    expect(records[1].properties).toMatchObject({ method: "google" });
  });

  it("drops out-of-range or unexpected values", async () => {
    const records: AnalyticsEvent[] = [];
    await request(testApp(records))
      .post("/v1/events")
      .send({
        name: "start_connect_click",
        network: "Instagram; DROP",
        method: "password",
        count: 99,
      })
      .expect(202);
    expect(records).toHaveLength(1);
    expect(records[0].properties).not.toHaveProperty("network");
    expect(records[0].properties).not.toHaveProperty("method");
    expect(records[0].properties).not.toHaveProperty("count");
  });
});
