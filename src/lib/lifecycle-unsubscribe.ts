import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Stateless unsubscribe tokens for lifecycle email.
 *
 * `v1.<base64url(JSON {u, k})>.<base64url(HMAC-SHA256)>` where `u` is the
 * Supabase user id and `k` the API key whose email carried the link. Tokens do
 * not expire: an unsubscribe link must keep working long after the email was
 * sent. They are signed with LIFECYCLE_EMAIL_SECRET, which is independent of
 * every other secret so it can be set (and kept) just for this purpose.
 */

export const MIN_LIFECYCLE_SECRET_LENGTH = 32;
const TOKEN_VERSION = "v1";
const MAX_TOKEN_LENGTH = 512;

export type UnsubscribeSubject = {
  userId: string;
  apiKeyId?: string;
};

export function isUsableLifecycleSecret(secret: string | undefined): secret is string {
  return (
    typeof secret === "string" &&
    secret.trim().length >= MIN_LIFECYCLE_SECRET_LENGTH
  );
}

export function createUnsubscribeToken(
  subject: UnsubscribeSubject,
  secret: string,
): string {
  if (!isUsableLifecycleSecret(secret)) {
    throw new Error(
      `LIFECYCLE_EMAIL_SECRET must be at least ${MIN_LIFECYCLE_SECRET_LENGTH} characters.`,
    );
  }
  if (!subject.userId) throw new Error("An unsubscribe token needs a user id.");
  const payload = Buffer.from(
    JSON.stringify({
      u: subject.userId,
      ...(subject.apiKeyId ? { k: subject.apiKeyId } : {}),
    }),
    "utf8",
  ).toString("base64url");
  return `${TOKEN_VERSION}.${payload}.${sign(payload, secret)}`;
}

/** Returns the subject for a valid token, or undefined for anything else. */
export function verifyUnsubscribeToken(
  token: unknown,
  secret: string | undefined,
): UnsubscribeSubject | undefined {
  if (!isUsableLifecycleSecret(secret)) return undefined;
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) {
    return undefined;
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return undefined;
  const [, payload, signature] = parts;
  if (!payload || !signature) return undefined;
  const expected = Buffer.from(sign(payload, secret), "utf8");
  const actual = Buffer.from(signature, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return undefined;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!decoded || typeof decoded !== "object") return undefined;
  const { u, k } = decoded as { u?: unknown; k?: unknown };
  if (typeof u !== "string" || !u || u.length > 128) return undefined;
  return {
    userId: u,
    ...(typeof k === "string" && k && k.length <= 128 ? { apiKeyId: k } : {}),
  };
}

export function unsubscribeUrl(baseUrl: string, token: string): string {
  const url = new URL("/v1/lifecycle/unsubscribe", baseUrl);
  url.searchParams.set("token", token);
  return url.toString();
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`socialfanout-lifecycle-unsubscribe:${TOKEN_VERSION}:${payload}`)
    .digest("base64url");
}
