import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PUBLIC_PLAN_SUMMARY } from "../src/lib/public-plan-copy.js";

const publicSurfaces = [
  "index.html", "index.md", "social-publishing-api.html", "social-publishing-api.md",
  "faq.html", "faq.md", "llms.txt", "llms-full.txt", "quickstart.html",
  "docs/quickstart.md", "docs/api.md", "signup.html", "signup.md", "setup.html",
  "publishing.html", "terms.html", "terms.md",
];
const detailedSurfaces = [
  "index.html", "index.md", "social-publishing-api.html", "social-publishing-api.md",
  "faq.html", "faq.md", "llms.txt", "llms-full.txt", "docs/quickstart.md",
  "docs/api.md", "signup.md", "terms.html", "terms.md",
];
const source = (file: string) => readFileSync(`public/${file}`, "utf8");
const plain = (text: string) => text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
  .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("public publish allowance accounting language", () => {
  it.each(publicSurfaces)("does not label the allowance as all attempts in %s", (file) => {
    expect(source(file)).not.toMatch(/publish attempts|publish-attempt|one attempted post/i);
  });

  it.each(detailedSurfaces)("explains acceptance and later failure accurately in %s", (file) => {
    const text = plain(source(file));
    expect(text).toContain("Each destination counts separately when its provider accepts the publish request.");
    expect(text).toContain("requests rejected before provider acceptance do not use your allowance.");
    expect(text).toContain("An accepted request still counts if delivery fails later;");
    expect(text).toContain("acceptance does not prove a post is live.");
    expect(text).toContain("Check unclear outcomes before retrying.");
  });

  it.each(["index.html", "index.md", "faq.html", "faq.md", "llms.txt", "llms-full.txt", "social-publishing-api.html"])("does not promise free or universally charged X failures in %s", (file) => {
    const text = source(file).replace(/\s+/g, " ");
    expect(text).not.toMatch(/Failed provider (?:attempts|calls) do not consume|releases it when the provider call fails|An accepted X request still counts if delivery fails later/);
    expect(text).toContain("X allowance and Link Pack accounting are separate from plan limits.");
    expect(text).toContain("Check the job receipt and destination before retrying an unclear X result.");
  });

  it("keeps structured offers, FAQ answers, and support copy consistent", () => {
    for (const file of ["index.html", "social-publishing-api.html", "faq.html"]) {
      const blocks = [...source(file).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .map((match) => JSON.parse(match[1]));
      const text = JSON.stringify(blocks);
      expect(text).toContain("3,000 destination publishes a month");
      expect(text).toMatch(/counted on provider acceptance|provider accepts the publish request/);
      expect(text).not.toContain("publish attempts");
    }
    expect(PUBLIC_PLAN_SUMMARY).toContain("requests rejected before provider acceptance do not use your allowance.");
    expect(PUBLIC_PLAN_SUMMARY).toContain("An accepted request still counts if delivery fails later;");
    expect(PUBLIC_PLAN_SUMMARY).not.toMatch(/publish attempts|one attempted post/i);
  });
});
