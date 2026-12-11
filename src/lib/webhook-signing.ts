import { createHmac, timingSafeEqual } from "node:crypto";

const signaturePrefix = "sha256=";

export function signWebhookPayload(payload: string, secret: string): string {
  assertSigningSecret(secret);

  return `${signaturePrefix}${createHmac("sha256", secret).update(payload, "utf8").digest("hex")}`;
}

export function verifyWebhookSignature(payload: string, signature: string | undefined, secret: string): boolean {
  assertSigningSecret(secret);

  if (!signature?.startsWith(signaturePrefix)) {
    return false;
  }

  const expected = signWebhookPayload(payload, secret);
  const expectedBuffer = Buffer.from(expected, "utf8");
  const receivedBuffer = Buffer.from(signature, "utf8");

  if (expectedBuffer.length !== receivedBuffer.length) {
    return false;
  }

  return timingSafeEqual(expectedBuffer, receivedBuffer);
}

function assertSigningSecret(secret: string): void {
  if (secret.trim() === "") {
    throw new Error("Webhook signing secret is required");
  }
}
