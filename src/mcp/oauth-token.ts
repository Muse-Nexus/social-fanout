import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
} from "jose";
import type { ApiKeyStore } from "../lib/api-key-store.js";
import type { McpOAuthGrantStore } from "../lib/mcp-oauth-grant-store.js";
import type {
  McpAccessTokenVerifier,
  McpClientSource,
  VerifiedMcpPrincipal,
} from "./remote.js";

export type McpJwtVerifier = (
  token: string,
  expected: { issuer: string; audience: string },
) => Promise<JWTPayload>;

export type CreateMcpAccessTokenVerifierOptions = {
  supabaseUrl: string;
  publicOrigin: string;
  grantStore: McpOAuthGrantStore;
  apiKeyStore: ApiKeyStore;
  /** Exact OAuth client-id mapping; never inferred from name, UA, or headers. */
  clientSourceMap?: Readonly<Record<string, McpClientSource>>;
  verifyJwt?: McpJwtVerifier;
};

export function createMcpAccessTokenVerifier(
  options: CreateMcpAccessTokenVerifierOptions,
): McpAccessTokenVerifier {
  const supabaseUrl = options.supabaseUrl.replace(/\/+$/, "");
  const issuer = `${supabaseUrl}/auth/v1`;
  const audience = `${new URL(options.publicOrigin).origin}/mcp`;
  const jwks = createRemoteJWKSet(
    new URL(`${issuer}/.well-known/jwks.json`),
  );
  const verifyJwt: McpJwtVerifier =
    options.verifyJwt ??
    (async (token, expected) => {
      const verified = await jwtVerify(token, jwks, {
        issuer: expected.issuer,
        audience: expected.audience,
      });
      return verified.payload;
    });

  return {
    async verifyAccessToken(token): Promise<VerifiedMcpPrincipal> {
      const payload = await verifyJwt(token, { issuer, audience });
      validateClaims(payload, { issuer, audience });

      const userId = payload.sub!;
      const clientId = payload.client_id as string;
      const grant = await options.grantStore.getActive(userId, clientId);
      if (!grant) {
        throw new Error("No active Social Fanout MCP grant exists.");
      }

      const key = await options.apiKeyStore.getOwnedRecord(
        userId,
        grant.apiKeyId,
      );
      if (!key?.keyFingerprint) {
        throw new Error("The MCP grant's API key is unavailable.");
      }

      return {
        userId,
        clientId,
        apiKeyId: key.id,
        apiKeyFingerprint: key.keyFingerprint,
        source: grant.source,
        productSurface:
          options.clientSourceMap?.[clientId] ??
          (grant.source === "claude" ? "claude" : "unknown"),
        expiresAt: payload.exp!,
        scopes: tokenScopes(payload),
      };
    },
  };
}

function validateClaims(
  payload: JWTPayload,
  expected: { issuer: string; audience: string },
): void {
  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== expected.issuer) {
    throw new Error("MCP token issuer mismatch.");
  }
  const audiences = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
  if (!audiences.includes(expected.audience)) {
    throw new Error("MCP token audience mismatch.");
  }
  if (typeof payload.exp !== "number" || payload.exp <= now) {
    throw new Error("MCP token is expired.");
  }
  if (typeof payload.nbf === "number" && payload.nbf > now + 30) {
    throw new Error("MCP token is not active yet.");
  }
  if (typeof payload.sub !== "string" || !payload.sub.trim()) {
    throw new Error("MCP token has no subject.");
  }
  if (
    typeof payload.client_id !== "string" ||
    !payload.client_id.trim()
  ) {
    throw new Error("MCP token has no OAuth client id.");
  }
}

function tokenScopes(payload: JWTPayload): string[] {
  if (typeof payload.scope === "string") {
    return payload.scope.split(/\s+/).filter(Boolean);
  }
  const scopes = payload.scopes;
  if (Array.isArray(scopes)) {
    return scopes.filter((scope): scope is string => typeof scope === "string");
  }
  return [];
}
