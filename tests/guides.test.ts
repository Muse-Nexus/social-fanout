import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

const dir = join(process.cwd(), "public", "guides");
const files = readdirSync(dir).filter((name) => name.endsWith(".html"));
const slugs = files.filter((name) => name !== "index.html").map((name) => name.replace(/\.html$/, ""));
const read = (name: string) => readFileSync(join(dir, name), "utf8");

describe("guides", () => {
  it("are exactly what scripts/build-guides.mjs produces", () => {
    const before = Object.fromEntries(files.map((name) => [name, read(name)]));
    execFileSync(process.execPath, ["scripts/build-guides.mjs"], { stdio: "pipe" });
    const after = readdirSync(dir).filter((name) => name.endsWith(".html"));
    expect(after.sort()).toEqual(files.slice().sort());
    for (const name of after) expect(read(name), name).toBe(before[name]);
  });

  it("serves the index and every guide on its canonical path", async () => {
    const server = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
    const index = await request(server).get("/guides/").expect(200);
    expect(index.text).toContain('rel="canonical" href="https://socialfanout.com/guides/"');
    expect(slugs.length).toBeGreaterThanOrEqual(14);
    for (const slug of slugs) {
      const page = await request(server).get(`/guides/${slug}`).expect(200);
      expect(page.text, slug).toContain(`rel="canonical" href="https://socialfanout.com/guides/${slug}"`);
      expect(index.text, slug).toContain(`href="/guides/${slug}"`);
    }
  });

  it("lists every guide in the sitemap and links only to guides that exist", () => {
    const sitemap = readFileSync(join(process.cwd(), "public", "sitemap.xml"), "utf8");
    expect(sitemap).toContain("<loc>https://socialfanout.com/guides/</loc>");
    for (const slug of slugs) {
      expect(sitemap, slug).toContain(`<loc>https://socialfanout.com/guides/${slug}</loc>`);
      for (const [, target] of read(`${slug}.html`).matchAll(/href="\/guides\/([a-z0-9-]+)"/g)) {
        expect(slugs, `${slug} -> ${target}`).toContain(target);
      }
    }
  });

  it("keeps every guide dry-run first and free of promises the service does not make", () => {
    for (const slug of slugs) {
      const html = read(`${slug}.html`);
      expect(html, slug).toMatch(/dry run/i);
      expect(html, slug).toContain("still depends on");
      expect(html, slug).not.toMatch(/guarantee|unlimited|official (?:Claude|n8n|Anthropic) partner|exactly.once delivery|instantly/i);
      expect(html, slug).toContain("$5.99 a month");
      JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)![1]);
    }
  });

  it("never offers scheduling on Pinterest and never puts a link in an X example", () => {
    expect(read("api-pinterest.html")).not.toContain("scheduledAt");
    expect(read("api-pinterest.html")).toContain("cannot be scheduled");
    for (const slug of slugs.filter((name) => name.endsWith("-x"))) {
      for (const [, code] of read(`${slug}.html`).matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)) {
        const post = code.replace(/https:\/\/socialfanout\.com\/[a-z0-9/]*/g, "");
        expect(post, slug).not.toMatch(/https?:\/\//);
      }
      expect(read(`${slug}.html`), slug).toContain("Link Pack");
    }
  });

  it("does not offer a Claude connector guide for LinkedIn, which the docs route through the dashboard, REST API or local MCP", () => {
    expect(slugs).not.toContain("claude-linkedin");
  });
});

describe("guide pages use the Inked palette", () => {
  it("loads inked-pages.css and no legacy theme on every guide", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("../public/guides/", import.meta.url);
    const files = readdirSync(dir).filter((file) => file.endsWith(".html"));
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const html = readFileSync(new URL(file, dir), "utf8");
      expect(html, file).toContain('href="/inked-pages.css?v=20261104"');
      expect(html, file).toContain('class="trust-page guide-page inked sf-editorial sf-guide"');
      expect(html, file).not.toContain('href="/brand.css"');
      expect(html, file).not.toContain('src="/theme.js"');
    }
  });
});
