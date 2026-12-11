import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

const page = (name: string) => readFileSync(join(process.cwd(), "public", name), "utf8");

describe("search intent without extra landing pages", () => {
  it("keeps the homepage focused on social publishing for agents and apps", () => {
    const html = page("index.html");
    expect(html).toContain("<title>Social Publishing for AI Agents &amp; Apps | Social Fanout</title>");
    expect(html).toContain('href="https://socialfanout.com/"');
    expect(html).toContain('href="/agents">Social posting for Claude and AI agents');
    expect(html).toContain("Use our REST API to add social publishing");
    expect(html).toContain('id="hero-h1">Approve one post.');
    expect(html).not.toContain('name="keywords"');
  });

  it("answers Claude and MCP intent with actual setup links and publishing limits", () => {
    const html = page("agents.html");
    expect(html).toContain("<title>Social Posting for Claude &amp; AI Agents via MCP | Social Fanout</title>");
    expect(html).toContain('href="https://socialfanout.com/agents"');
    expect(html).toContain('href="/quickstart#claude"');
    expect(html).toContain('href="/connectors"');
    expect(html).toContain('href="/social-publishing-api"');
    expect(html).toContain("Hosted publishing requires an exact dry run and confirmation token");
    expect(html).toContain("local MCP publish tool sends to one destination per call");
    expect(html).toContain("not a claim of an official Claude or ChatGPT listing");
    expect(html).not.toMatch(/unlimited publishing|guaranteed rankings|official Claude partner/i);
  });
});


describe("canonical Markdown alternatives", () => {
  const app = () => createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
  it.each([
    ["/index.md", "/"],
    ["/faq.md", "/faq"],
    ["/social-publishing-api.md", "/social-publishing-api"],
  ])("keeps %s readable and consolidates on %s", async (source, canonical) => {
    const response = await request(app()).get(source).expect(200);
    expect(response.headers.link).toBe(`<https://socialfanout.com${canonical}>; rel="canonical"`);
    expect(response.text).toContain("# ");
    expect(page("sitemap.xml")).not.toContain(`<loc>https://socialfanout.com${source}</loc>`);
    expect(page("sitemap.xml")).toContain(`<loc>https://socialfanout.com${canonical}</loc>`);
  });
  it("does not collapse unique API documentation onto a marketing page", async () => {
    const response = await request(app()).get("/docs/api.md").expect(200);
    expect(response.headers.link).toBeUndefined();
    expect(page("sitemap.xml")).toContain("https://socialfanout.com/docs/api.md");
  });
});
