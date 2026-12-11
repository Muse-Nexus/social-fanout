import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { HEADLINE_VARIANTS } from "../src/lib/headline-experiment.js";
import {
  CLAIMS_LEDGER_FORBIDDEN_STRINGS,
  claimsLedgerHits,
} from "./claims-ledger-forbidden-strings-fixture.js";
import { createTestAdapter } from "./helpers.js";

// The pages posts, bios and directory listings link to, keyed by public path,
// plus the Markdown twins those pages advertise with rel="alternate".
// Comparison and terms pages are not listed: they have to name competitor
// features and restrictions, so a blanket scan of public/ would be wrong.
const LINKED_PAGES: Record<string, string> = {
  "/": "public/index.html",
  "/agents": "public/agents.html",
  "/social-publishing-api": "public/social-publishing-api.html",
  "/faq": "public/faq.html",
  "/llms.txt": "public/llms.txt",
  "/quickstart": "public/quickstart.html",
  "/docs/quickstart.md": "public/docs/quickstart.md",
  "/index.md": "public/index.md",
  "/faq.md": "public/faq.md",
  "/social-publishing-api.md": "public/social-publishing-api.md",
  // Every post's call to action lands on /signup.
  "/signup": "public/signup.html",
  "/signup.md": "public/signup.md",
};

function repositoryFile(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}

function app() {
  return createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
}

describe("claims-ledger literal scan of linked public pages", () => {
  it("matches forbidden strings in any letter case, including inside other words", () => {
    expect(claimsLedgerHits("Social Fanout does not Auto-Reply.")).toHaveLength(1);
    expect(claimsLedgerHits("Is it a Hosted MCP server?")).toHaveLength(1);
    expect(claimsLedgerHits("how many platform types")).toHaveLength(1);
    expect(claimsLedgerHits("Comments replies are sent only on an explicit request")).toEqual([]);
  });

  it("matches phrases split by a line wrap, an inline tag or an entity", () => {
    expect(
      claimsLedgerHits("there is no hosted remote\n        MCP endpoint."),
    ).toHaveLength(1);
    expect(
      claimsLedgerHits("<strong>TikTok</strong> comments are unavailable"),
    ).toHaveLength(1);
    expect(claimsLedgerHits("Auto&#8209;reply on any&nbsp;platform")).toHaveLength(2);
    expect(claimsLedgerHits("**TikTok** comments are unavailable")).toHaveLength(1);
    expect(
      claimsLedgerHits('<meta name="description" content="Post to every\n  platform" />'),
    ).toHaveLength(1);
    expect(
      claimsLedgerHits(
        '<script type="application/ld+json">{"text": "not a hosted <b>MCP</b> server"}</script>',
      ),
    ).toHaveLength(1);
  });

  it("does not double-count a phrase that every view sees", () => {
    expect(claimsLedgerHits("<p>Social Fanout does not auto-reply.</p>")).toHaveLength(1);
    expect(claimsLedgerHits("auto-reply and\nauto-reply")).toHaveLength(2);
  });

  it("ignores page scripts and styles when reading rendered text", () => {
    expect(
      claimsLedgerHits("<script>const label = 'any' +\n 'platform';</script><p>ok</p>"),
    ).toEqual([]);
  });

  it("keeps the ledger strings this scan was written to catch", () => {
    for (const literal of [
      "any platform",
      "auto-reply",
      "remote MCP",
      "hosted MCP",
      "forever",
      "TikTok comments",
      "$9.99",
      "$11.99",
      "$119.90",
    ]) {
      expect(CLAIMS_LEDGER_FORBIDDEN_STRINGS).toContain(literal);
    }
  });

  it("finds no forbidden string in the source of any linked page", () => {
    const hits = Object.values(LINKED_PAGES).flatMap((path) =>
      claimsLedgerHits(repositoryFile(path)).map((hit) => `${path}: ${hit}`),
    );
    expect(hits).toEqual([]);
  });

  it("finds no forbidden string in the pages as the server sends them", async () => {
    const server = app();
    const urls = Object.keys(LINKED_PAGES).flatMap((url) =>
      // The homepage is rendered per headline cohort, so check every one.
      url === "/" ? HEADLINE_VARIANTS.map((variant) => `/?v=${variant}`) : [url],
    );
    const hits: string[] = [];
    for (const url of urls) {
      const response = await request(server).get(url);
      expect(`${url} ${response.status}`).toBe(`${url} 200`);
      hits.push(...claimsLedgerHits(response.text).map((hit) => `${url}: ${hit}`));
    }
    expect(hits).toEqual([]);
  });
});
