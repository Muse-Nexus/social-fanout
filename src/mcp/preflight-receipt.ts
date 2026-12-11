import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { VerifiedMcpPrincipal } from "./remote.js";

type JsonObject = Record<string, unknown>;

const OMITTED_WHEN_BLANK = new Set([
  "connectionId",
  "pageId",
  "privacyLevel",
  "publishMode",
]);

export type McpPreflightReceipt = {
  confirmationToken: string;
  expiresAt: string;
};

export type McpPreflightReceiptManager = {
  issue(
    principal: VerifiedMcpPrincipal,
    publishArguments: JsonObject,
  ): McpPreflightReceipt;
  verify(
    token: string,
    principal: VerifiedMcpPrincipal,
    publishArguments: JsonObject,
  ): boolean;
  /** Stable for one exact principal + publish intent, independent of token nonce. */
  idempotencyKey(
    principal: VerifiedMcpPrincipal,
    publishArguments: JsonObject,
  ): string;
};

export type CreateMcpPreflightReceiptManagerOptions = {
  secret: string;
  now?: () => number;
  ttlSeconds?: number;
};

type ReceiptPayload = {
  v: 1;
  exp: number;
  binding: string;
  nonce: string;
};

export function createMcpPreflightReceiptManager(
  options: CreateMcpPreflightReceiptManagerOptions,
): McpPreflightReceiptManager {
  if (options.secret.length < 16) {
    throw new Error("MCP preflight receipt secret is too short.");
  }
  const now = options.now ?? Date.now;
  const ttlSeconds = options.ttlSeconds ?? 10 * 60;
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 30 ||
    ttlSeconds > 60 * 60
  ) {
    throw new Error("MCP preflight receipt TTL is invalid.");
  }
  // Domain separation prevents a token minted here from being meaningful to
  // another feature that uses the same owner-managed root secret.
  const signingKey = createHmac("sha256", options.secret)
    .update("socialfanout:mcp-preflight:v1")
    .digest();

  return {
    issue(principal, publishArguments) {
      const exp = Math.floor(now() / 1000) + ttlSeconds;
      const payload: ReceiptPayload = {
        v: 1,
        exp,
        binding: bindingDigest(principal, publishArguments),
        nonce: randomBytes(16).toString("base64url"),
      };
      const encoded = Buffer.from(JSON.stringify(payload)).toString(
        "base64url",
      );
      const signature = sign(encoded, signingKey);
      return {
        confirmationToken: `${encoded}.${signature}`,
        expiresAt: new Date(exp * 1000).toISOString(),
      };
    },

    verify(token, principal, publishArguments) {
      const [encoded, signature, extra] = token.split(".");
      if (!encoded || !signature || extra !== undefined) return false;
      const expectedSignature = sign(encoded, signingKey);
      if (!safeEqual(signature, expectedSignature)) return false;
      let payload: unknown;
      try {
        payload = JSON.parse(
          Buffer.from(encoded, "base64url").toString("utf8"),
        );
      } catch {
        return false;
      }
      if (!isReceiptPayload(payload)) return false;
      const nowSeconds = Math.floor(now() / 1000);
      if (payload.exp <= nowSeconds || payload.exp > nowSeconds + ttlSeconds) {
        return false;
      }
      return safeEqual(
        payload.binding,
        bindingDigest(principal, publishArguments),
      );
    },

    idempotencyKey(principal, publishArguments) {
      return `mcp-confirm:${bindingDigest(principal, publishArguments)}`;
    },
  };
}

function bindingDigest(
  principal: VerifiedMcpPrincipal,
  publishArguments: JsonObject,
): string {
  return sha256(
    stableJson({
      principal: {
        userId: principal.userId,
        clientId: principal.clientId,
        apiKeyId: principal.apiKeyId,
      },
      publishArguments: receiptArguments(publishArguments),
    }),
  );
}

function receiptArguments(input: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const key of Object.keys(input).sort()) {
    if (key === "dryRun" || key === "confirmationToken") continue;
    if (
      key === "scheduledAt" &&
      typeof input[key] === "string" &&
      input[key].trim() === ""
    ) {
      continue;
    }
    if (
      OMITTED_WHEN_BLANK.has(key) &&
      typeof input[key] === "string" &&
      input[key].trim() === ""
    ) {
      continue;
    }
    if (key === "scheduledAt" && typeof input[key] === "string") {
      const milliseconds = Date.parse(input[key]);
      result[key] = Number.isNaN(milliseconds)
        ? input[key]
        : new Date(milliseconds).toISOString();
      continue;
    }
    result[key] = input[key];
  }
  // The REST client always materializes these defaults. Treat omitted and
  // explicit forms as one irreversible publish intent so a fresh dry run
  // cannot bypass an ambiguous-outcome claim with equivalent syntax.
  result.mediaUrls ??= [];
  result.scheduledAt ??= null;
  if (result.connectionId === result.accountId) delete result.connectionId;
  return result;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as JsonObject;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sign(encodedPayload: string, key: Buffer): string {
  return createHmac("sha256", key)
    .update(encodedPayload)
    .digest("base64url");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

function isReceiptPayload(value: unknown): value is ReceiptPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value as Partial<ReceiptPayload>;
  return (
    payload.v === 1 &&
    typeof payload.exp === "number" &&
    Number.isInteger(payload.exp) &&
    typeof payload.binding === "string" &&
    /^[a-f0-9]{64}$/.test(payload.binding) &&
    typeof payload.nonce === "string" &&
    /^[A-Za-z0-9_-]{22}$/.test(payload.nonce)
  );
}
