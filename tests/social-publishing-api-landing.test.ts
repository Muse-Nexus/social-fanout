import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

function app() {
  return createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
}

function publicFile(path: string): string {
  return readFileSync(join(process.cwd(), "public", path), "utf8");
}

describe("social publishing API acquisition page", () => {
  it("serves one canonical HTML route and a markdown alternate", async () => {
    const server = app();

    const page = await request(server)
      .get("/social-publishing-api")
      .expect(200);
    expect(page.text).toContain(
      '<link rel="canonical" href="https://socialfanout.com/social-publishing-api"',
    );
    expect(page.text).toContain(
      '<link rel="alternate" type="text/markdown" href="/social-publishing-api.md"',
    );

    await request(server)
      .get("/social-publishing-api.html?ref=legacy")
      .expect(308)
      .expect(
        "Location",
        "/social-publishing-api?ref=legacy",
      );

    const markdown = await request(server)
      .get("/social-publishing-api.md")
      .expect(200);
    expect(markdown.text).toContain(
      "Looking to wire up social? Start with one publishing API.",
    );
  });

  it("leads with the solved problem and a runnable, accurate contract", () => {
    const html = publicFile("social-publishing-api.html");

    expect(html).toContain(
      "Looking to wire up social?",
    );
    expect(html).toContain(
      "One publishing API for provider-specific work.",
    );
    expect(html).toContain("POST /v1/publish");
    expect(html).toContain(
      '-H <span class="v">"x-api-key: $SOCIAL_FANOUT_KEY"</span>',
    );
    expect(html).toContain('"targets"</span>: ["bluesky", "twitter"]');
    expect(html).toContain('"dryRun"</span>: true');
    expect(html).toContain("requested: 3");
    expect(html).toContain("succeeded: 3");
    expect(html).toContain("failed: 0");
    expect(html).toContain("as many as 20 connected targets");
  });

  it("keeps publishing availability explicit and bounded", () => {
    const html = publicFile("social-publishing-api.html");

    for (const provider of [
      "X",
      "LinkedIn members",
      "LinkedIn Pages",
      "TikTok",
      "Facebook Pages",
      "Bluesky",
      "Reddit",
      "Discord",
      "Email",
      "Instagram",
      "Threads",
      "Pinterest",
      "YouTube",
    ]) {
      expect(html).toContain(`<td>${provider}</td>`);
    }

    expect(html).toContain("Available");
    expect(html).toContain("In review");
    expect(html).toContain("Sandbox");
    expect(html).toContain("Limited");
    expect(html).toContain(
      "<td>LinkedIn members</td>\n                  <td><span class=\"status available\">Available</span></td>",
    );
    expect(html).toContain(
      '<td>LinkedIn Pages</td>\n                  <td><span class="status limited">Administered Pages</span></td>',
    );
    expect(html).toContain(
      "<td>Instagram</td>\n                  <td><span class=\"status available\">Available</span></td>",
    );
    expect(html).toContain(
      "<td>Threads</td>\n                  <td><span class=\"status available\">Available</span></td>",
    );
    expect(html).toContain(
      "<td>Pinterest</td>\n                  <td><span class=\"status available\">Available</span></td>",
    );
    expect(html).toContain(
      "Instagram, Threads, Pinterest, Bluesky, Reddit, and Discord are available publishing destinations",
    );
    expect(html).toContain(
      "LinkedIn member publishing is available for eligible connected profiles, with periodic reconnect when LinkedIn does not issue refresh access. LinkedIn Page publishing works for Pages administered by the connected member under Development Tier, and refreshable Page connections renew on publish; Standard Tier review is pending for unrestricted customer Page access.",
    );
    expect(html).toContain(
      "Pending destinations do not enter the live publishing lane",
    );
    expect(html).toContain(
      "This is a publishing matrix. Comments, replies, and messages are",
    );
    for (const page of ["social-publishing-api.html", "social-publishing-api.md", "index.html", "index.md", "llms.txt", "llms-full.txt"]) {
      expect(publicFile(page)).toContain("Email publishing is unavailable on Social Fanout.");
    }
    expect(html).not.toContain("All 12 destinations are live");
    expect(html).not.toContain("Publish anywhere without limits");
  });

  it("has attributable trial, Builder, and Pro conversion paths", () => {
    const html = publicFile("social-publishing-api.html");

    expect(html).toContain("/start?ref=developer-api&amp;utm_source=organic&amp;utm_medium=seo&amp;utm_campaign=social_publishing_api");
    expect(html).toContain("/signup?plan=builder&amp;ref=developer-api&amp;utm_source=organic&amp;utm_medium=seo&amp;utm_campaign=social_publishing_api");
    expect(html).toContain("/signup?plan=pro&amp;ref=developer-api&amp;utm_source=organic&amp;utm_medium=seo&amp;utm_campaign=social_publishing_api");
    expect(html).toContain("Start your 7-day trial →");
    expect(html).toContain('<p class="price">$5.99 <span>/ month</span></p>');
    expect(html).toContain('<p class="price">$7.99 <span>/ month</span></p>');
    expect(html).toContain("3,000 destination publishes/month");
    expect(html).toContain("Then posting pauses until you pick a plan.");
    expect(html).not.toMatch(/RIDEORDIE|mode=signup|normally \$19|Founder/);
    expect(html).toContain(
      "X link-bearing posts use separate Link Pack credits",
    );
  });

  it("instruments the lander with lp_view and CTA click telemetry", () => {
    const html = publicFile("social-publishing-api.html");

    // Paid traffic previously landed in a telemetry blackout: the page never
    // emitted lp_view, so spend was unmeasurable. Keep the beacons wired.
    expect(html).toContain('<script src="/attribution.js?v=20260908"></script>');
    expect(html).toContain('window.SFTelemetry.beacon("lp_view"');
    expect(html).toContain('window.SFTelemetry.beacon("lp_cta_click"');
    expect(html).toContain("developer-api-v1");
    expect(html).toContain('a[href^="/start"]');
  });

  it("keeps JSON-LD parseable and appears in internal discovery surfaces", () => {
    const html = publicFile("social-publishing-api.html");
    const blocks = [
      ...html.matchAll(
        /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g,
      ),
    ];

    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(() => JSON.parse(block[1])).not.toThrow();
    }

    expect(publicFile("index.html")).toContain(
      'href="/social-publishing-api">For developers</a>',
    );
    expect(publicFile("llms.txt")).toContain(
      "[Social publishing API](https://socialfanout.com/social-publishing-api)",
    );
    expect(publicFile("sitemap.xml")).toContain(
      "<loc>https://socialfanout.com/social-publishing-api</loc>",
    );
  });
});
