import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";
import { createHealthRouter } from "../src/routes/health.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";

describe("GET /health", () => {
  it("returns service health without authentication", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/health").expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      service: "social-publisher-api",
      status: "live",
    });
    expect(response.body.timestamp).toEqual(expect.any(String));
    expect(response.body.uptimeSeconds).toEqual(expect.any(Number));
  });
});

describe("public 404 fallback", () => {
  it("serves the branded not-found page for unknown public browser paths", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/definitely-missing")
      .set("Accept", "text/html")
      .expect(404);

    expect(response.text).toContain("Page not found");
    expect(response.text).toContain("Social Fanout");
    expect(response.text).toContain('href="/faq"');
    expect(response.text).toContain('href="/health/ready"');
    expect(response.text).toContain("API readiness");
    expect(response.text).not.toContain("Service status");
  });
});

describe("public static asset caching", () => {
  it("caches mutable styles and scripts briefly with background revalidation", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    for (const pathname of ["/brand.css", "/theme.js"]) {
      const response = await request(app).get(pathname).expect(200);

      expect(response.headers["cache-control"]).toBe(
        "public, max-age=3600, stale-while-revalidate=86400",
      );
    }
  });

  it("caches stable visual assets longer without making HTML immutable", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const texture = await request(app)
      .get("/textures/handmade-paper.jpg")
      .expect(200);
    expect(texture.headers["cache-control"]).toBe(
      "public, max-age=604800, stale-while-revalidate=2592000",
    );

    const notFoundPage = await request(app).get("/404.html").expect(200);
    expect(notFoundPage.headers["cache-control"]).toBe("public, max-age=0");
  });
});

describe("GET /health/ready", () => {
  it("returns readiness checks without authentication", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/health/ready").expect(200);

    expect(response.body).toMatchObject({
      ok: true,
      service: "social-publisher-api",
      status: "ready",
      checks: {
        apiKeyStore: { ok: true, durationMs: expect.any(Number) },
        runtimeStore: { ok: true, durationMs: expect.any(Number) },
        connectionsStore: { ok: true, durationMs: expect.any(Number) },
      },
    });
  });

  it("returns degraded readiness without leaking dependency errors", async () => {
    const app = express();
    app.use(
      createHealthRouter({
        readinessChecks: [
          {
            name: "database",
            check: async () => {
              throw new Error("Supabase service-role-key leaked detail");
            },
          },
        ],
      }),
    );

    const response = await request(app).get("/health/ready").expect(503);

    expect(response.body).toMatchObject({
      ok: false,
      service: "social-publisher-api",
      status: "degraded",
      checks: {
        database: {
          ok: false,
          durationMs: expect.any(Number),
          error: "Health check failed.",
        },
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("service-role-key");
  });

  it("fails closed and sanitizes an engagement schema readiness failure", async () => {
    const engagementStore = createMemoryEngagementStore();
    engagementStore.checkReadiness = async () => {
      throw new Error(
        "column reply_claimed_at does not exist; service-role-key detail",
      );
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      engagementStore,
    });

    const response = await request(app).get("/health/ready").expect(503);

    expect(response.body.checks.engagementStore).toMatchObject({
      ok: false,
      error: "Health check failed.",
    });
    expect(JSON.stringify(response.body)).not.toContain("reply_claimed_at");
    expect(JSON.stringify(response.body)).not.toContain("service-role-key");
  });

  it("bounds slow readiness checks with a timeout", async () => {
    const app = express();
    app.use(
      createHealthRouter({
        timeoutMs: 1,
        readinessChecks: [
          {
            name: "slowDependency",
            check: async () => {
              await new Promise((resolve) => setTimeout(resolve, 100));
            },
          },
        ],
      }),
    );

    const response = await request(app).get("/health/ready").expect(503);

    expect(response.body.checks.slowDependency).toMatchObject({
      ok: false,
      error: "Health check timed out.",
    });
  });
});
