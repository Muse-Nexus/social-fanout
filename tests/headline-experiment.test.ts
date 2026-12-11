import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";
import {
  assignHeadlineVariant,
  HEADLINE_SUPPORTING_PROMISE,
  HEADLINE_VARIANT_TEXT,
  isHeadlineVariant,
  renderHeadlineVariant,
} from "../src/lib/headline-experiment.js";

const BASE_HTML =
  '<html><head><title>x</title></head><body>' +
  '<h1 id="hero-h1">Turn the AI you already use<br /><span class="grad">Let it fan out.</span></h1>' +
  "</body></html>";

function sentences(text: string): string[] {
  return text
    .split(/[.!?]+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

describe("headline-experiment unit", () => {
  it("freezes every historical cohort onto the owner-approved message spine", () => {
    expect(sentences(HEADLINE_SUPPORTING_PROMISE)).toHaveLength(1);
    expect(HEADLINE_SUPPORTING_PROMISE).toBe(
      "Use Claude, Codex, ChatGPT Actions, OpenClaw, Hermes, or your own AI agent.",
    );
    expect(new Set(Object.values(HEADLINE_VARIANT_TEXT))).toEqual(
      new Set([
        "Approve one post. Publish to the accounts you choose.",
      ]),
    );
  });

  it("assigns evenly four ways from the injected rng", () => {
    expect(assignHeadlineVariant(() => 0.1)).toBe("a");
    expect(assignHeadlineVariant(() => 0.4)).toBe("b");
    expect(assignHeadlineVariant(() => 0.6)).toBe("c");
    expect(assignHeadlineVariant(() => 0.9)).toBe("d");
  });

  it("validates variant strings", () => {
    expect(isHeadlineVariant("a")).toBe(true);
    expect(isHeadlineVariant("b")).toBe(true);
    expect(isHeadlineVariant("c")).toBe(true);
    expect(isHeadlineVariant("d")).toBe(true);
    expect(isHeadlineVariant("e")).toBe(false);
    expect(isHeadlineVariant(undefined)).toBe(false);
  });

  it("injects the cohort flag and renders the fixed headline for cohort A", () => {
    const out = renderHeadlineVariant(BASE_HTML, "a");
    expect(out).toContain('window.__SF_VARIANT="a";');
    expect(out).toContain('<h1 id="hero-h1" data-variant="a">');
    expect(out).toContain("Publish to the accounts you choose.");
  });

  it("keeps legacy cohort B on the fixed headline", () => {
    const out = renderHeadlineVariant(BASE_HTML, "b");
    expect(out).toContain('window.__SF_VARIANT="b";');
    expect(out).toContain('<h1 id="hero-h1" data-variant="b">');
    expect(out).toContain("Publish to the accounts you choose.");
    expect(out).not.toContain("Stop rebuilding social APIs");
  });

  it("keeps legacy cohort C on the fixed headline", () => {
    const out = renderHeadlineVariant(BASE_HTML, "c");
    expect(out).toContain('window.__SF_VARIANT="c";');
    expect(out).toContain('<h1 id="hero-h1" data-variant="c">');
    expect(out).toContain("Publish to the accounts you choose.");
    expect(out).not.toContain("A result for each target");
  });

  it("keeps legacy cohort D on the fixed headline", () => {
    const out = renderHeadlineVariant(BASE_HTML, "d");
    expect(out).toContain('window.__SF_VARIANT="d";');
    expect(out).toContain('<h1 id="hero-h1" data-variant="d">');
    expect(out).toContain("Publish to the accounts you choose.");
    expect(out).not.toContain("Send a dry run");
  });
});

function landingApp() {
  return createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
}

describe("landing page server-side bucketing", () => {
  it("uses the fixed default without assigning a cookie on first visit", async () => {
    const res = await request(landingApp()).get("/").expect(200);
    const setCookie = String(res.headers["set-cookie"] ?? "");
    expect(setCookie).toBe("");
    expect(res.headers["cache-control"]).toContain("private");
    expect(res.headers["vary"]).toContain("Cookie");
    expect(res.text).toMatch(/window\.__SF_VARIANT="(a|b|c|d)";/);
    expect(res.text).toContain(HEADLINE_SUPPORTING_PROMISE);
  });

  it("retires an existing sf_v=b cookie without changing the message", async () => {
    const res = await request(landingApp())
      .get("/")
      .set("Cookie", "sf_v=b")
      .expect(200);
    expect(res.text).toContain('window.__SF_VARIANT="a";');
    expect(res.text).toContain('data-variant="a"');
    expect(res.text).toContain("Publish to the accounts you choose.");
    expect(res.text).not.toContain("Stop rebuilding social APIs");
  });

  it("retires an existing sf_v=c cookie without changing the message", async () => {
    const res = await request(landingApp())
      .get("/")
      .set("Cookie", "sf_v=c")
      .expect(200);
    expect(res.text).toContain('window.__SF_VARIANT="a";');
    expect(res.text).toContain('data-variant="a"');
    expect(res.text).toContain("Publish to the accounts you choose.");
    expect(res.text).not.toContain("A result for each target");
  });

  it("lets ?v override the cookie for QA", async () => {
    const res = await request(landingApp())
      .get("/?v=c")
      .set("Cookie", "sf_v=b")
      .expect(200);
    expect(res.text).toContain('window.__SF_VARIANT="c";');
    // The rendered hero H1 carries the C marker, not B (the B/C strings also
    // live in the client fallback script, so assert on the H1 marker).
    expect(res.text).toContain('<h1 id="hero-h1" data-variant="c">');
    expect(res.text).not.toContain('<h1 id="hero-h1" data-variant="b">');
    expect(String(res.headers["set-cookie"] ?? "")).toContain("sf_v=;");
    expect(String(res.headers["set-cookie"] ?? "")).toContain("Expires=Thu, 01 Jan 1970");
  });
});
