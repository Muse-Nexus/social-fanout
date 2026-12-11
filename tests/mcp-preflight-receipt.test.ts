import { describe, expect, it } from "vitest";
import { createMcpPreflightReceiptManager } from "../src/mcp/preflight-receipt.js";
import type { VerifiedMcpPrincipal } from "../src/mcp/remote.js";

const START = Date.parse("2026-09-26T00:00:00.000Z");

describe("MCP publish preflight receipts", () => {
  it("binds an expiring receipt to the principal and every publish field", () => {
    let now = START;
    const receipts = createMcpPreflightReceiptManager({
      secret: "preflight-test-secret-value",
      now: () => now,
      ttlSeconds: 600,
    });
    const args = publishArguments();
    const receipt = receipts.issue(principal(), { ...args, dryRun: true });

    expect(
      receipts.verify(receipt.confirmationToken, principal(), {
        ...args,
        dryRun: false,
      }),
    ).toBe(true);
    expect(
      receipts.verify(receipt.confirmationToken, principal(), args),
    ).toBe(true);

    for (const changed of [
      { ...args, text: "changed" },
      { ...args, accountId: "other-connection" },
      { ...args, mediaUrls: ["https://cdn.example/other.png"] },
      { ...args, scheduledAt: "2026-09-28T00:00:00.000Z" },
    ]) {
      expect(
        receipts.verify(receipt.confirmationToken, principal(), changed),
      ).toBe(false);
    }
    expect(
      receipts.verify(receipt.confirmationToken, {
        ...principal(),
        apiKeyId: "other-key",
      }, args),
    ).toBe(false);

    const tampered = `${receipt.confirmationToken.slice(0, -1)}x`;
    expect(receipts.verify(tampered, principal(), args)).toBe(false);

    now += 600_000;
    expect(receipts.verify(receipt.confirmationToken, principal(), args)).toBe(
      false,
    );
  });

  it("derives one opaque retry key per exact intent across fresh receipt nonces", () => {
    const receipts = createMcpPreflightReceiptManager({
      secret: "preflight-test-secret-value",
      now: () => START,
    });
    const args = publishArguments();
    const first = receipts.issue(principal(), args);
    const second = receipts.issue(principal(), args);

    expect(receipts.idempotencyKey(principal(), args)).toMatch(
      /^mcp-confirm:[a-f0-9]{64}$/,
    );
    expect(receipts.idempotencyKey(principal(), args)).toBe(
      receipts.idempotencyKey(principal(), args),
    );
    expect(first.confirmationToken).not.toBe(second.confirmationToken);
    expect(receipts.idempotencyKey(principal(), args)).toBe(
      receipts.idempotencyKey(principal(), args),
    );
    const { mediaUrls: _media, scheduledAt: _schedule, ...omittedDefaults } =
      args;
    expect(receipts.idempotencyKey(principal(), omittedDefaults)).toBe(
      receipts.idempotencyKey(principal(), {
        ...omittedDefaults,
        mediaUrls: [],
        scheduledAt: null,
      }),
    );
    expect(receipts.idempotencyKey(principal(), omittedDefaults)).toBe(
      receipts.idempotencyKey(principal(), {
        ...omittedDefaults,
        connectionId: omittedDefaults.accountId,
        pageId: "",
        privacyLevel: "\t",
        scheduledAt: "   ",
      }),
    );
    expect(receipts.idempotencyKey(principal(), args)).toBe(
      receipts.idempotencyKey(principal(), {
        ...args,
        scheduledAt: "2026-09-27T00:00:00Z",
      }),
    );
    expect(receipts.idempotencyKey(principal(), args)).not.toBe(
      receipts.idempotencyKey(principal(), { ...args, text: "Different" }),
    );
  });
});

function principal(): VerifiedMcpPrincipal {
  return {
    userId: "user-1",
    clientId: "client-1",
    apiKeyId: "key-1",
    apiKeyFingerprint: "a".repeat(64),
    source: "openai",
    productSurface: "chatgpt",
    expiresAt: Math.floor(START / 1000) + 3600,
    scopes: ["openid"],
  };
}

function publishArguments(): Record<string, unknown> {
  return {
    accountId: "connection-1",
    platform: "bluesky",
    text: "Exact approved text",
    mediaUrls: ["https://cdn.example/image.png"],
    scheduledAt: "2026-09-27T00:00:00.000Z",
  };
}
