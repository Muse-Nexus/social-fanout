import { describe, it, expect } from "vitest";
import { createInboxTools, searchHelp } from "../src/lib/inbox-tools.js";

describe("inbox help tools", () => {
  const [lookup] = createInboxTools();

  it("exposes a lookup_help tool with a query schema", () => {
    expect(lookup.name).toBe("lookup_help");
    expect(lookup.inputSchema).toMatchObject({
      type: "object",
      required: ["query"],
    });
  });

  it("answers pricing questions from the help base", async () => {
    const out = await lookup.run({ query: "how much is the Pro plan?" });
    expect(out.toLowerCase()).toContain("pro");
    expect(out).toContain("$7.99");
  });

  it("answers platform-support questions", async () => {
    const out = await lookup.run({ query: "do you support bluesky?" });
    expect(out.toLowerCase()).toContain("bluesky");
    expect(out).toContain("Email publishing is unavailable on Social Fanout.");
  });

  it("falls back to docs links when nothing matches", async () => {
    const out = await lookup.run({ query: "zzz nonsense qwerty" });
    expect(out).toContain("socialfanout.com/docs");
  });

  it("never asserts per-account facts (no PII surface)", async () => {
    const out = await lookup.run({ query: "what is my plan and usage" });
    expect(out.toLowerCase()).not.toContain("your plan is");
  });

  it("ranks exact keyword hits above incidental substring hits", () => {
    const hits = searchHelp("pricing");
    expect(hits[0]?.id).toBe("pricing");
  });
});
