// Owner-only insights. The existing ADMIN_TOKEN is exchanged only in a same-origin
// POST; the browser receives a short-lived signed session, never the shared secret.
import { Router, urlencoded, json, type Request, type Response, type NextFunction } from "express";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { loadAdminInsights } from "../lib/admin-insights.js";
import type { AdminInsightsDays } from "../lib/admin-insights-types.js";
import { renderAdminDashboard, renderAdminLogin, renderAdminUnavailable } from "./admin-view.js";

export type AdminRouterOptions = {
  adminToken?: string;
  /** Retained for caller compatibility; emails never grant owner access. */
  adminEmails?: string[];
  publicOrigin?: string;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  fetchImpl?: typeof fetch;
  qaFeedbackIds?: ReadonlySet<string>;
  /** Explicit immutable Auth user IDs only. Empty by default; never inferred. */
  ownerUserIds?: ReadonlySet<string>;
  now?: () => Date;
};

const COOKIE_NAME = "__Host-socialfanout_owner";
const SESSION_SECONDS = 30 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_IP_ATTEMPTS = 5;
const MAX_GLOBAL_ATTEMPTS = 30;
const MAX_RATE_BUCKETS = 1000;

export function createAdminRouter(options: AdminRouterOptions = {}): Router {
  const router = Router();
  const now = options.now ?? (() => new Date());
  const token = options.adminToken;
  const origin = configuredOrigin(options.publicOrigin);
  const configured = typeof token === "string" && token.length >= 32 && token.length <= 4096 && Boolean(origin);
  const sessionKey = configured ? createHmac("sha256", token!).update("socialfanout-owner-session-v1").digest() : null;
  const attempts = new Map<string, { count: number; resetAt: number }>();
  let globalAttempts = { count: 0, resetAt: 0 };
  const accountSignInEnabled = Boolean(options.ownerUserIds?.size && options.supabaseUrl && options.supabaseServiceRoleKey);
  const loginPage = (message?: string): string => renderAdminLogin(message, { accountSignInEnabled });
  const issueSession = (res: Response, account?: { userId: string; bearer: string }): void => {
    const issuedAt = Math.floor(now().getTime() / 1000);
    const common = `${issuedAt}.${issuedAt + SESSION_SECONDS}.${randomBytes(24).toString("base64url")}`;
    const payload = account
      ? `v2.${common}.${Buffer.from(account.userId).toString("base64url")}.${credentialBinding(account.bearer, sessionKey!)}`
      : `v1.${common}`;
    const signature = createHmac("sha256", sessionKey!).update(payload).digest("base64url");
    res.append("Set-Cookie", `${COOKIE_NAME}=${payload}.${signature}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}`);
  };

  router.use("/admin", (req, res, next) => {
    res.set({
      "Cache-Control": "private, no-store, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
    });
    // Retire the former raw-secret cookie without accepting it for authorization.
    if (readCookie(req, "pf_admin") !== undefined) {
      res.append("Set-Cookie", "pf_admin=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
    }
    next();
  });

  const rejectSession = (req: Request, res: Response): false => {
    if (isAdminApi(req)) res.status(401).json({ error: "owner_session_required" });
    else sendHtml(res, 401, loginPage("Sign in to view owner insights."));
    return false;
  };
  const requireOwner = async (req: Request, res: Response): Promise<boolean> => {
    if (!configured || !sessionKey) {
      sendUnavailable(req, res, 503, "Owner access is unavailable. Check the server's admin configuration.");
      return false;
    }
    const session = validSession(readCookie(req, COOKIE_NAME), sessionKey, now().getTime());
    if (Object.prototype.hasOwnProperty.call(req.query, "token") || !session) return rejectSession(req, res);
    if (session.kind === "account") {
      const bearer = browserBearer(req);
      if (!options.ownerUserIds?.has(session.userId) || !options.supabaseUrl || !options.supabaseServiceRoleKey || !bearer || !safeMatch(credentialBinding(bearer, sessionKey), session.binding)) return rejectSession(req, res);
      const verification = await verifyOwnerAccount(bearer, options, session.userId);
      if (verification.status === "denied") return rejectSession(req, res);
      if (verification.status === "unavailable") {
        sendUnavailable(req, res, 503, "Owner account verification is temporarily unavailable.");
        return false;
      }
    }
    return true;
  };

  const limitLogin = (req: Request, res: Response, next: () => void): void => {
    const time = now().getTime();
    if (time >= globalAttempts.resetAt) globalAttempts = { count: 0, resetAt: time + LOGIN_WINDOW_MS };
    for (const [key, bucket] of attempts) if (time >= bucket.resetAt) attempts.delete(key);
    const remote = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const key = createHmac("sha256", sessionKey ?? "unconfigured-admin-rate-limit").update(remote).digest("hex");
    const existing = attempts.get(key);
    if ((!existing && attempts.size >= MAX_RATE_BUCKETS) || (existing && existing.count >= MAX_IP_ATTEMPTS) || globalAttempts.count >= MAX_GLOBAL_ATTEMPTS) {
      const resetAt = existing?.resetAt ?? globalAttempts.resetAt;
      res.setHeader("Retry-After", Math.max(1, Math.ceil((resetAt - time) / 1000)));
      if (req.path.toLowerCase() === "/admin/login/session") res.status(429).json({ error: "owner_sign_in_rate_limited" });
      else sendHtml(res, 429, loginPage("Too many sign-in attempts. Please try again later."));
      return;
    }
    globalAttempts.count += 1;
    attempts.set(key, { count: (existing?.count ?? 0) + 1, resetAt: existing?.resetAt ?? time + LOGIN_WINDOW_MS });
    next();
  };

  // Validate origin and rate-limit before accepting any submitted secret.
  router.post("/admin/login", (req, res, next) => {
    if (!configured) {
      sendHtml(res, 503, renderAdminUnavailable("Owner access is unavailable. Check the server's admin configuration."));
      return;
    }
    if (!sameOrigin(req, origin!)) {
      sendHtml(res, 403, loginPage("Sign-in must come from this site's owner login page."));
      return;
    }
    limitLogin(req, res, next);
  }, urlencoded({ extended: false, limit: "8kb", parameterLimit: 4 }), json({ limit: "8kb" }), (req, res) => {
    const provided: unknown = req.body?.token;
    if (typeof provided !== "string" || provided.length > 4096 || !safeMatch(provided, token!)) {
      sendHtml(res, 401, loginPage("The owner secret was not accepted."));
      return;
    }
    issueSession(res);
    res.redirect(303, "/admin");
  });

  // Prepared account sign-in remains disabled until an operator explicitly
  // configures immutable owner IDs. Customer roles and metadata never grant it.
  router.post("/admin/login/session", (req, res, next) => {
    if (!configured || !accountSignInEnabled) {
      res.status(404).json({ error: "owner_account_sign_in_unavailable" });
      return;
    }
    if (!sameOrigin(req, origin!)) {
      res.status(403).json({ error: "same_origin_required" });
      return;
    }
    limitLogin(req, res, next);
  }, async (req, res) => {
    const bearer = browserBearer(req);
    if (!bearer) {
      res.status(401).json({ error: "owner_account_required" });
      return;
    }
    const verified = await verifyOwnerAccount(bearer, options);
    if (verified.status !== "verified") {
      res.status(verified.status === "unavailable" ? 503 : 401).json({ error: verified.status === "unavailable" ? "owner_account_verification_unavailable" : "owner_account_required" });
      return;
    }
    issueSession(res, { userId: verified.userId, bearer });
    res.status(200).json({ ok: true });
  });

  router.post("/admin/logout", (req, res) => {
    if (!configured || !origin) {
      sendHtml(res, 503, renderAdminUnavailable("Owner access is unavailable."));
      return;
    }
    if (!sameOrigin(req, origin)) {
      sendHtml(res, 403, renderAdminUnavailable("Sign-out must come from this site."));
      return;
    }
    // Logout never accesses owner data and safely clears an expired session too.
    res.append("Set-Cookie", `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`);
    res.redirect(303, "/admin");
  });

  router.get("/admin/health", async (req, res) => {
    if (await requireOwner(req, res)) res.json({ ok: true });
  });

  const insights = async (req: Request, res: Response): Promise<void> => {
    if (!await requireOwner(req, res)) return;
    const days = Object.keys(req.query).some((name) => name !== "days") ? null : parseDays(req.query.days);
    if (!days) {
      sendUnavailable(req, res, 400, "Choose a reporting period of 7, 30, or 90 days.");
      return;
    }
    if (!options.supabaseUrl || !options.supabaseServiceRoleKey) {
      sendUnavailable(req, res, 503, "The insights data connection is unavailable.");
      return;
    }
    try {
      const model = await loadAdminInsights({
        supabaseUrl: options.supabaseUrl,
        supabaseServiceRoleKey: options.supabaseServiceRoleKey,
        fetchImpl: options.fetchImpl,
        qaFeedbackIds: options.qaFeedbackIds,
        days,
        now,
      });
      if (isAdminApi(req)) res.json(model);
      else sendHtml(res, 200, renderAdminDashboard(model));
    } catch {
      // No vendor payloads, credentials, customer content or URLs in boundary errors.
      sendUnavailable(req, res, 503, "The insights data connection is temporarily unavailable.");
    }
  };
  router.get("/admin/api/insights", insights);
  router.get("/admin", (req, res, next) => {
    // Remove legacy URL credentials immediately; they never authenticate a request.
    if (Object.prototype.hasOwnProperty.call(req.query, "token")) {
      res.redirect(303, "/admin");
      return;
    }
    next();
  }, insights);
  router.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (!/^\/admin(?:\/|$)/i.test(req.path)) { next(error); return; }
    const code = error && typeof error === "object" && "status" in error ? error.status : undefined;
    // Body parser errors can contain submitted input. Never reflect their text.
    sendUnavailable(req, res, code === 413 ? 413 : 400, "The sign-in request could not be accepted.");
  });
  return router;
}

function configuredOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/" || (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:"))) return null;
    return parsed.origin;
  } catch { return null; }
}

function sameOrigin(req: Request, expected: string): boolean {
  return req.get("origin") === expected && !["cross-site", "none"].includes(req.get("sec-fetch-site") ?? "");
}

function safeMatch(provided: string, expected: string): boolean {
  // Fixed-size digests avoid leaking the configured secret length through comparison.
  const a = createHmac("sha256", "socialfanout-owner-comparison").update(provided).digest();
  const b = createHmac("sha256", "socialfanout-owner-comparison").update(expected).digest();
  return timingSafeEqual(a, b);
}

type OwnerSession = { kind: "manual" } | { kind: "account"; userId: string; binding: string };
function validSession(value: string | undefined, key: Buffer, timeMs: number): OwnerSession | null {
  if (!value || value.length > 512) return null;
  const parts = value.split(".");
  const manual = parts.length === 5 && parts[0] === "v1";
  const account = parts.length === 7 && parts[0] === "v2";
  if ((!manual && !account) || !/^\d{10}$/.test(parts[1]!) || !/^\d{10}$/.test(parts[2]!) || !/^[A-Za-z0-9_-]{32}$/.test(parts[3]!) || !/^[A-Za-z0-9_-]{43}$/.test(parts.at(-1)!)) return null;
  const issuedAt = Number(parts[1]);
  const expiresAt = Number(parts[2]);
  const time = Math.floor(timeMs / 1000);
  if (expiresAt !== issuedAt + SESSION_SECONDS || issuedAt > time + 30 || time >= expiresAt) return null;
  const expected = createHmac("sha256", key).update(parts.slice(0, -1).join(".")).digest("base64url");
  if (!safeMatch(parts.at(-1)!, expected)) return null;
  if (manual) return { kind: "manual" };
  if (!/^[A-Za-z0-9_-]{1,171}$/.test(parts[4]!) || !/^[A-Za-z0-9_-]{43}$/.test(parts[5]!)) return null;
  const userId = Buffer.from(parts[4]!, "base64url").toString("utf8");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) return null;
  return { kind: "account", userId, binding: parts[5]! };
}

function credentialBinding(bearer: string, key: Buffer): string {
  return createHmac("sha256", key).update("owner-account-binding\0").update(bearer).digest("base64url");
}

function browserBearer(req: Request): string | undefined {
  const authorization = req.get("authorization");
  // An invalid explicit Authorization header never falls back to a cookie.
  const bearer = authorization === undefined ? readCookie(req, "pf_sb_token") : /^Bearer [^\s]+$/.test(authorization) ? authorization.slice(7) : undefined;
  return bearer && bearer.length <= 16_384 && bearer.startsWith("eyJ") && bearer.split(".").length === 3 && !jwtPayloadHasOAuthClient(bearer) ? bearer : undefined;
}

function readCookie(req: Request, name: string): string | undefined {
  const matches = (req.get("cookie") ?? "").split(/;\s*/).filter((part) => part.startsWith(`${name}=`));
  if (matches.length !== 1) return undefined;
  try { return decodeURIComponent(matches[0]!.slice(name.length + 1)); } catch { return undefined; }
}

function parseDays(value: unknown): AdminInsightsDays | null {
  if (value === undefined) return 30;
  return value === "7" ? 7 : value === "30" ? 30 : value === "90" ? 90 : null;
}

function sendHtml(res: Response, status: number, body: string): void {
  res.status(status).type("html").send(body);
}

function sendUnavailable(req: Request, res: Response, status: number, message: string): void {
  if (isAdminApi(req)) res.status(status).json({ error: "owner_insights_unavailable", message });
  else sendHtml(res, status, renderAdminUnavailable(message));
}

function isAdminApi(req: Request): boolean { return req.path.toLowerCase().startsWith("/admin/api/"); }

// Mirrors the browser-session boundary in app.ts without importing the app.
// Decoding is a denial check only; GET /auth/v1/user establishes authenticity.
function jwtPayloadHasOAuthClient(token: string): boolean {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
    return typeof payload === "object" && payload !== null && !Array.isArray(payload) && "client_id" in payload;
  } catch { return true; }
}

type AccountVerification = { status: "verified"; userId: string } | { status: "denied" | "unavailable" };
async function verifyOwnerAccount(bearer: string, options: AdminRouterOptions, expectedUserId?: string): Promise<AccountVerification> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<AccountVerification>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve({ status: "unavailable" }); }, 5_000);
  });
  const verification = (async (): Promise<AccountVerification> => {
    try {
      const response = await (options.fetchImpl ?? fetch)(`${options.supabaseUrl!.replace(/\/$/, "")}/auth/v1/user`, {
        method: "GET", headers: { apikey: options.supabaseServiceRoleKey!, Authorization: `Bearer ${bearer}`, Accept: "application/json" },
        signal: controller.signal, redirect: "error", cache: "no-store",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { status: response.status === 401 || response.status === 403 ? "denied" : "unavailable" };
      }
      const declared = response.headers.get("content-length");
      if ((declared !== null && Number(declared) > 65_536) || !response.body) { await response.body?.cancel(); return { status: "unavailable" }; }
      const reader = response.body.getReader();
      let length = 0;
      let json = "";
      const decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > 65_536) { await reader.cancel(); return { status: "unavailable" }; }
          json += decoder.decode(chunk.value, { stream: true });
        }
        json += decoder.decode();
      } finally { reader.releaseLock(); }
      const value: unknown = JSON.parse(json);
      if (!value || typeof value !== "object" || Array.isArray(value)) return { status: "unavailable" };
      const user = value as { id?: unknown; email_confirmed_at?: unknown; confirmed_at?: unknown; deleted_at?: unknown; is_anonymous?: unknown };
      const confirmation = typeof user.email_confirmed_at === "string" ? user.email_confirmed_at : typeof user.confirmed_at === "string" ? user.confirmed_at : undefined;
      if (typeof user.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.id) || !options.ownerUserIds?.has(user.id) || (expectedUserId && user.id !== expectedUserId) || user.deleted_at || user.is_anonymous === true || !confirmation || !Number.isFinite(Date.parse(confirmation))) return { status: "denied" };
      return { status: "verified", userId: user.id };
    } catch { return { status: "unavailable" }; }
  })();
  try { return await Promise.race([verification, deadline]); }
  finally { if (timer) clearTimeout(timer); controller.abort(); }
}
