import { describe, expect, it } from "vitest";
import { OWNED_MCP_TOOLS } from "../src/mcp/ordinary-owned.js";
import { TEXT_COMMENT_MCP_TOOLS } from "../src/mcp/ordinary-text-comment.js";
import {
  HOSTED_TOOL_DESCRIPTIONS,
  hostedToolDescription,
} from "../src/mcp/remote.js";
import { FANOUT_MCP_TOOLS } from "../src/mcp/server.js";

const HOSTED_TOOLS: Array<{ name: string; description: string }> = [
  ...FANOUT_MCP_TOOLS,
  ...OWNED_MCP_TOOLS,
  ...TEXT_COMMENT_MCP_TOOLS,
];

// Wording that directs the model instead of describing the tool.
const DIRECTIVES: RegExp[] = [
  /\balways\b/iu,
  /\bnever (?:generate|replace|resend|silently|invent)\b/iu,
  /\bmust never\b/iu,
  /\bconfirm with the user\b/iu,
  /\bobtain (?:explicit )?(?:user )?confirmation\b/iu,
  /\b(?:first )?call (?:with )?dryRun\b/iu,
  /\bgenerate a unique\b/iu,
  /\bpreserve (?:it|returned)\b/iu,
  /\bshow the exact\b/iu,
  /\bread fanout_/iu,
  /\buse the original\b/iu,
];

describe("hosted connector tool descriptions", () => {
  it("gives every served tool a display title for annotations.title", () => {
    for (const tool of [...FANOUT_MCP_TOOLS, ...OWNED_MCP_TOOLS, ...TEXT_COMMENT_MCP_TOOLS]) {
      const title = (tool as { title?: unknown }).title;
      expect(typeof title, tool.name).toBe("string");
      expect((title as string).length, tool.name).toBeGreaterThan(0);
    }
  });

  it("overrides only tools the hosted connector can serve", () => {
    const served = new Set(HOSTED_TOOLS.map((tool) => tool.name));
    for (const name of Object.keys(HOSTED_TOOL_DESCRIPTIONS)) {
      expect(served.has(name), name).toBe(true);
    }
  });

  it("describes every hosted tool without directing the model", () => {
    for (const tool of HOSTED_TOOLS) {
      const description = hostedToolDescription(tool);
      expect(description.length, tool.name).toBeGreaterThan(20);
      for (const directive of DIRECTIVES) {
        expect(description, `${tool.name} ${directive}`).not.toMatch(directive);
      }
      // No description sends the model to a different tool.
      for (const other of HOSTED_TOOLS) {
        if (other.name === tool.name) continue;
        expect(description, `${tool.name} names ${other.name}`).not.toContain(
          other.name,
        );
      }
    }
  });

  it("describes hosted publishing by its confirmation token, not the local request key", () => {
    const description = HOSTED_TOOL_DESCRIPTIONS.fanout_publish_post;
    expect(description).toContain("confirmationToken");
    expect(description).toContain("dryRun=true");
    expect(description).toContain("the user has approved");
    expect(description).not.toContain("requestKey");
    expect(description).not.toContain("Local stdio");
  });

  it("keeps the approval and safety facts on every hosted write tool", () => {
    expect(HOSTED_TOOL_DESCRIPTIONS.fanout_cancel_job).toContain(
      "the user has asked to cancel",
    );
    expect(HOSTED_TOOL_DESCRIPTIONS.fanout_publish_owned_media).toContain(
      "the user confirmed",
    );
    expect(
      HOSTED_TOOL_DESCRIPTIONS.fanout_publish_text_with_first_comment,
    ).toContain("the user confirmed");
    expect(
      HOSTED_TOOL_DESCRIPTIONS.fanout_publish_with_first_comment,
    ).toContain("explicitly authorized");
    expect(
      HOSTED_TOOL_DESCRIPTIONS.fanout_publish_with_first_comment,
    ).toContain("a new key starts a new command");
  });

  it("leaves the released local descriptions unchanged", () => {
    const local = FANOUT_MCP_TOOLS.find(
      (tool) => tool.name === "fanout_publish_post",
    );
    expect(local?.description).toContain("Always call with dryRun=true first");
    expect(hostedToolDescription({ name: "fanout_health", description: "x" })).toBe("x");
  });
});
