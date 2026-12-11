import { describe, expect, it } from "vitest";
import { createMcpInternalGrantBroker } from "../src/mcp/internal-grant.js";
import type { VerifiedMcpPrincipal } from "../src/mcp/remote.js";

const principal: VerifiedMcpPrincipal = {
  userId: "11111111-1111-4111-8111-111111111111",
  clientId: "openai-client",
  apiKeyId: "key-primary",
  apiKeyFingerprint: "a".repeat(64),
  source: "openai",
  productSurface: "chatgpt",
  expiresAt: Math.floor(Date.now() / 1000) + 600,
  scopes: ["openid"],
};

describe("MCP internal grant broker", () => {
  it("exchanges the external principal for a temporary one-key credential", async () => {
    const broker = createMcpInternalGrantBroker();
    let issued = "";

    await broker.runWithGrant(principal, async (token) => {
      issued = token;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(token).not.toBe("external-oauth-bearer");
      await expect(broker.resolve(token, "key-primary")).resolves.toBe(
        principal.userId,
      );
      await expect(broker.resolve(token, "key-other")).resolves.toBeUndefined();
    });

    await expect(broker.resolve(issued, "key-primary")).resolves.toBeUndefined();
  });

  it("expires and cleans up grants even when the tool call fails", async () => {
    let now = 1_000;
    const broker = createMcpInternalGrantBroker({ now: () => now, ttlMs: 10 });
    let issued = "";

    await expect(
      broker.runWithGrant(principal, async (token) => {
        issued = token;
        now = 1_011;
        await expect(
          broker.resolve(token, "key-primary"),
        ).resolves.toBeUndefined();
        throw new Error("synthetic tool failure");
      }),
    ).rejects.toThrow("synthetic tool failure");

    await expect(broker.resolve(issued, "key-primary")).resolves.toBeUndefined();
  });
});
