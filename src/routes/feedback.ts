import { Router } from "express";
import { rateLimit } from "express-rate-limit";

export type FeedbackRouterOptions = {
  publicOrigin: string;
  resolveUserId?: (token: string) => Promise<string | undefined>;
  supabaseUrl?: string;
  serviceRoleKey?: string;
  fetchImpl?: typeof fetch;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const pages = new Set(["setup", "publishing", "posts", "inbox", "connections", "keys", "settings", "other"]);
/** Private, explicit user feedback. No analytics, notifications or AI processing. */
export function createFeedbackRouter(options: FeedbackRouterOptions): Router {
  const router = Router();
  router.post("/v1/feedback", rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false,
    message: { ok: false, error: { code: "rate_limited" } } }), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const fail = (status: number, code: string) => res.status(status).json({ ok: false, error: { code } });
    if (req.get("origin") !== options.publicOrigin) { fail(403, "same_origin_required"); return; }
    const token = req.get("authorization")?.match(/^Bearer ([^\s]+)$/)?.[1];
    if (!token || !options.resolveUserId) { fail(401, "sign_in_required"); return; }
    let owner: string | undefined;
    try { owner = await options.resolveUserId(token); } catch { /* fail closed */ }
    if (!owner) { fail(401, "sign_in_required"); return; }
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) { fail(400, "invalid_feedback"); return; }
    const b = body as Record<string, unknown>;
    if (Object.keys(b).some(k => !["id", "category", "message", "contactEmail", "page"].includes(k)) ||
        typeof b.id !== "string" || !uuid.test(b.id) ||
        (typeof b.category !== "string" || !["bug", "idea", "other"].includes(b.category)) ||
        typeof b.message !== "string" || !b.message.trim() || b.message.length > 4000 ||
        (b.contactEmail !== undefined && (typeof b.contactEmail !== "string" || b.contactEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.contactEmail))) ||
        (b.page !== undefined && (typeof b.page !== "string" || !pages.has(b.page)))) {
      fail(400, "invalid_feedback"); return;
    }
    if (!options.supabaseUrl || !options.serviceRoleKey) { fail(503, "feedback_unavailable"); return; }
    try {
      const result = await (options.fetchImpl ?? fetch)(`${options.supabaseUrl.replace(/\/$/, "")}/rest/v1/rpc/submit_product_feedback`, {
        method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { apikey: options.serviceRoleKey, Authorization: `Bearer ${options.serviceRoleKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ p_id: b.id, p_owner: owner, p_category: b.category, p_message: b.message.trim(), p_contact_email: b.contactEmail ?? null, p_page: b.page ?? null }),
      });
      if (!result.ok) { fail(503, "feedback_unavailable"); return; }
      const receipt: unknown = await result.json();
      if (receipt === "rate_limited") { fail(429, "rate_limited"); return; }
      if (receipt === "conflict") { fail(409, "feedback_conflict"); return; }
      if (receipt !== "saved") { fail(503, "feedback_unavailable"); return; }
      res.status(201).json({ ok: true, id: b.id });
    } catch { fail(503, "feedback_unavailable"); }
  });
  return router;
}
