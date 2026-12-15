import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The API docs once said the strict contract and the MCP publish tool did not
// take a Pinterest destination link, after both had started accepting it. Keep
// the sentence tied to the code it describes.
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("Pinterest link docs match the code", () => {
  const docs = read("public/docs/api.md").replace(/\s+/g, " ");
  const strictAllowsLink = /allowedFields = new Set\(\[[^\]]*"link"/.test(read("src/routes/strict-publish.ts"));
  const mcpAllowsLink = /\n\s+link: \{\s*type: "string"/.test(read("src/mcp/server.ts"));

  it("finds link in both the strict contract and the MCP publish tool", () => {
    expect({ strictAllowsLink, mcpAllowsLink }).toEqual({ strictAllowsLink: true, mcpAllowsLink: true });
  });

  it("says so in the API docs", () => {
    expect(docs).not.toMatch(/`link` is not yet accepted/);
    expect(docs).toContain("The `strict-v1` contract and the MCP publish tool (`fanout_publish_post`) accept `link` too, for Pinterest only.");
  });
});
