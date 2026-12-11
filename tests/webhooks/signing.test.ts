import { describe, expect, it } from "vitest";
import { signWebhookPayload, verifyWebhookSignature } from "../../src/lib/webhook-signing.js";

describe("webhook signing", () => {
  const payload = JSON.stringify({ event: "post.published", postId: "post_123" });
  const secret = "whsec_test_secret";

  it("signs payloads with a sha256 HMAC prefix", () => {
    const signature = signWebhookPayload(payload, secret);

    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/);
  });

  it("verifies a valid signature", () => {
    const signature = signWebhookPayload(payload, secret);

    expect(verifyWebhookSignature(payload, signature, secret)).toBe(true);
  });

  it("rejects a signature for a tampered payload", () => {
    const signature = signWebhookPayload(payload, secret);
    const tamperedPayload = JSON.stringify({ event: "post.failed", postId: "post_123" });

    expect(verifyWebhookSignature(tamperedPayload, signature, secret)).toBe(false);
  });

  it("rejects missing, malformed, or truncated signatures", () => {
    const signature = signWebhookPayload(payload, secret);

    expect(verifyWebhookSignature(payload, undefined, secret)).toBe(false);
    expect(verifyWebhookSignature(payload, signature.replace("sha256=", "md5="), secret)).toBe(false);
    expect(verifyWebhookSignature(payload, signature.slice(0, -2), secret)).toBe(false);
  });

  it("requires a non-empty signing secret", () => {
    expect(() => signWebhookPayload(payload, "")).toThrow("Webhook signing secret is required");
    expect(() => verifyWebhookSignature(payload, "sha256=test", " ")).toThrow("Webhook signing secret is required");
  });
});
