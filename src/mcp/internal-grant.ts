import { createHash, randomBytes } from "node:crypto";
import type {
  McpInternalGrantBroker,
  VerifiedMcpPrincipal,
} from "./remote.js";

type InternalGrant = {
  userId: string;
  apiKeyId: string;
  expiresAtMs: number;
};

export type CreateMcpInternalGrantBrokerOptions = {
  now?: () => number;
  ttlMs?: number;
};

/**
 * Replaces an external OAuth bearer with a short-lived server-only credential
 * while one MCP tool calls the existing first-party REST implementation. The
 * OAuth token terminates at /mcp and is never passed through to another
 * resource, log surface, or downstream request.
 */
export function createMcpInternalGrantBroker(
  options: CreateMcpInternalGrantBrokerOptions = {},
): McpInternalGrantBroker {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 30_000;
  if (!Number.isFinite(ttlMs) || ttlMs < 1 || ttlMs > 300_000) {
    throw new Error("MCP internal grant TTL is invalid.");
  }
  const grants = new Map<string, InternalGrant>();

  return {
    async runWithGrant<T>(principal: VerifiedMcpPrincipal, operation: (token: string) => Promise<T>): Promise<T> {
      const token = randomBytes(32).toString("base64url");
      const tokenHash = sha256(token);
      grants.set(tokenHash, {
        userId: principal.userId,
        apiKeyId: principal.apiKeyId,
        expiresAtMs: now() + ttlMs,
      });
      try {
        return await operation(token);
      } finally {
        grants.delete(tokenHash);
      }
    },

    async resolve(token, apiKeyId) {
      if (!token || !apiKeyId) return undefined;
      const grant = grants.get(sha256(token));
      if (!grant) return undefined;
      if (grant.expiresAtMs <= now()) {
        grants.delete(sha256(token));
        return undefined;
      }
      return grant.apiKeyId === apiKeyId ? grant.userId : undefined;
    },
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
