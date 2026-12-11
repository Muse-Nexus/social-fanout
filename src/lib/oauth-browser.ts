import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import { isOpaqueOAuthState, oauthStateHash } from "./oauth-transaction-store.js";

export const oauthBrowserCookieName = (state: string) => `__Host-sfoauth_${oauthStateHash(state).slice(0, 20)}`;
export const oauthCsrfCookieName = (state: string) => `__Host-sfoauth_csrf_${oauthStateHash(state).slice(0, 20)}`;
export const oauthSecretHash = (secret: string) => createHash("sha256").update(secret).digest("hex");
export const oauthCookieOptions = { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/", maxAge: 10 * 60 * 1000 };

export function oauthCookieValue(request: Request, name: string): string | undefined {
  const matches = (request.header("cookie") ?? "").split(";").map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
  // Duplicate cookies are ambiguous; never choose an attacker-controlled ordering.
  if (matches.length !== 1) return undefined;
  try { return decodeURIComponent(matches[0].slice(name.length + 1)); } catch { return undefined; }
}

export function oauthBrowserHash(request: Request, state: unknown): string | undefined {
  if (!isOpaqueOAuthState(state)) return undefined;
  const secret = oauthCookieValue(request, oauthBrowserCookieName(state));
  return secret && /^[A-Za-z0-9_-]{43}$/.test(secret) ? oauthSecretHash(secret) : undefined;
}

export function oauthHandoffUrl(publicOrigin: string, state: string): string {
  const url = new URL("/v1/oauth/authorize", publicOrigin);
  url.searchParams.set("state", state);
  return url.toString();
}

export function clearOAuthBrowserCookie(response: Response, state: string): void {
  response.clearCookie(oauthBrowserCookieName(state), { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
}
