import type {
  AdminFeedback,
  AdminInsights,
  AdminInsightsDays,
  AdminRegistration,
  AdminSourceCoverage,
} from "./admin-insights-types.js";

export type AdminInsightsOptions = {
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  fetchImpl?: typeof fetch;
  days?: AdminInsightsDays;
  now?: () => Date;
  qaFeedbackIds?: ReadonlySet<string>;
};

type JsonRecord = Record<string, unknown>;
type AuthRow = {
  id: string; email: string | null; createdAt: string; verified: boolean;
  lastSignInAt: string | null; deleted: boolean; anonymous: boolean;
};
type KeyRow = {
  id: string; userId: string | null; createdAt: string; revoked: boolean;
  fingerprint: string | null; plan: string | null; status: string | null;
  source: string | null; trialExpiresAt: string | null;
};
type EventRow = {
  id: string; occurredAt: string; type: string; keyId: string | null;
  fingerprint: string | null; recordId: string | null; sessionId: string | null; source: string | null;
};
type SourceResult<T> = { rows: T[]; coverage: AdminSourceCoverage };
type ParseRow<T> = (value: unknown) => T | null;

const PAGE_SIZE = 200;
const MAX_PAGES = 10;
const REQUEST_TIMEOUT_MS = 8_000;
const SOURCE_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DISPLAY_LIMIT = 100;
const MILLISECONDS_PER_DAY = 86_400_000;
const EVENT_TYPES = ["signup", "connection_created", "publish_succeeded", "publish_accepted", "fanout_completed", "lp_view", "lp_cta_click", "signup_view", "start_account_submit", "signup_checkout_click"];
const PAID_PLANS = new Set(["starter", "builder", "pro", "scale"]);
const KEY_SELECT = "id,user_id,created_at,revoked_at,key_fingerprint,plan:billing->>plan,status:billing->>status,source:billing->>source,trialExpiresAt:billing->>trialExpiresAt";
const EVENT_SELECT = "id,occurred_at,event_type,api_key_id,api_key_fingerprint,sessionId:properties->>sessionId,apiKeyRecordId:properties->>apiKeyRecordId,source:properties->>source";
const FEEDBACK_SELECT = "id,owner_user_id,category,message,contact_email,page,created_at";

/** Service-role reads are projected here; this owner-only model is never analytics input. */
export async function loadAdminInsights(options: AdminInsightsOptions): Promise<AdminInsights> {
  const now = (options.now ?? (() => new Date()))();
  const nowMs = now.getTime();
  const days = options.days === 7 || options.days === 90 ? options.days : 30;
  const sinceMs = nowMs - days * MILLISECONDS_PER_DAY;
  const since = new Date(sinceMs).toISOString();
  const base = options.supabaseUrl.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = { apikey: options.supabaseServiceRoleKey, Authorization: `Bearer ${options.supabaseServiceRoleKey}`, Prefer: "count=exact", Accept: "application/json" };
  const [auth, keys, events, feedbackSource] = await Promise.all([
    readSource<AuthRow>({ base, path: "/auth/v1/admin/users", auth: true, headers, fetchImpl, parse: parseAuth }),
    readSource<KeyRow>({ base, path: "/rest/v1/api_keys", query: { select: KEY_SELECT, order: "created_at.desc,id.asc" }, headers, fetchImpl, parse: parseKey }),
    readSource<EventRow>({ base, path: "/rest/v1/analytics_events", query: { select: EVENT_SELECT, event_type: `in.(${EVENT_TYPES.join(",")})`, occurred_at: `gte.${since}`, order: "occurred_at.desc,id.asc" }, headers, fetchImpl, parse: parseEvent }),
    readSource<AdminFeedback>({ base, path: "/rest/v1/product_feedback", query: { select: FEEDBACK_SELECT, created_at: `gte.${since}`, order: "created_at.desc,id.asc" }, headers, fetchImpl, parse: (row) => parseFeedback(row, options.qaFeedbackIds) }),
  ]);
  const users = auth.rows.filter((user) => !user.deleted && !user.anonymous).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const usersById = new Map(users.map((user) => [user.id, user]));
  const cohort = users.filter((user) => inPeriod(user.createdAt, sinceMs, nowMs)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const cohortIds = new Set(cohort.map((user) => user.id));
  const windowEvents = events.rows.filter((event) => inPeriod(event.occurredAt, sinceMs, nowMs));
  const windowFeedback = feedbackSource.rows.filter((row) => inPeriod(row.createdAt, sinceMs, nowMs)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const authComplete = complete(auth);
  const keysComplete = complete(keys);
  const eventsComplete = complete(events);
  const feedbackComplete = complete(feedbackSource);
  const notes = [
    "Registrations come from Auth accounts, excluding deleted and anonymous accounts; Auth confirmation is shown separately.",
    `The funnel follows accounts registered in the selected ${days}-day period. Activity counts are events, not people.`,
    "Checkout completion, current plan access, and verified cash payments are separate. Payments have not been reconciled; no revenue is inferred.",
    "Current billing categories describe non-revoked keys; an account with multiple keys can appear in more than one category.",
    "Funnel stages use only durable key IDs or fingerprints. Unlinked activity, activity before registration, and queued publishes are excluded; stages report observed events.",
    "Feedback is unclassified unless its exact ID is configured as internal QA. Unclassified feedback is not a verified customer testimonial.",
    "Whole-product activity includes operator and test events. Event counts are not unique people or conversion rates.",
    "Update opt-ins are separate in the shared audience; not included here.",
    "The browser checks for registrations while this owner dashboard is open; it does not send external notifications.",
  ];

  const userKeys = new Map<string, KeyRow[]>();
  const identities = new Map<string, Set<string>>();
  for (const key of keys.rows) {
    if (!key.userId || !usersById.has(key.userId)) continue;
    const owned = userKeys.get(key.userId) ?? [];
    owned.push(key);
    userKeys.set(key.userId, owned);
    for (const identity of [key.id, key.fingerprint]) {
      if (!identity) continue;
      const owners = identities.get(identity) ?? new Set<string>();
      owners.add(key.userId);
      identities.set(identity, owners);
    }
  }
  const connected = new Set<string>();
  const published = new Set<string>();
  let ambiguousEvents = false;
  for (const event of windowEvents) {
    if (event.type !== "connection_created" && event.type !== "publish_succeeded") continue;
    const matched = new Set<string>();
    for (const identity of [event.keyId, event.fingerprint, event.recordId]) {
      if (!identity) continue;
      for (const owner of identities.get(identity) ?? []) matched.add(owner);
    }
    // Conflicting identifiers cannot establish which account performed the action.
    if (matched.size > 1) { ambiguousEvents = true; continue; }
    const userId = [...matched][0];
    if (!userId || !cohortIds.has(userId)) continue;
    const user = usersById.get(userId)!;
    if (Date.parse(event.occurredAt) < Date.parse(user.createdAt)) continue;
    if (event.type === "connection_created") connected.add(userId);
    else published.add(userId);
  }
  if (ambiguousEvents) notes.push("Some activity has conflicting account identifiers and is excluded from funnel stages.");

  const checkoutEvents = windowEvents.filter((event) => event.type === "signup" && (event.source === "stripe_checkout" || event.source === "stripe_checkout_webhook"));
  const missingCheckoutIds = checkoutEvents.some((event) => !event.sessionId);
  if (missingCheckoutIds) notes.push("Some checkout events have no session ID; the deduplicated checkout count is unavailable.");
  const currentStates = new Map<string, Set<string>>();
  const paid = new Set<string>();
  const stripeTrial = new Set<string>();
  const reverseTrial = new Set<string>();
  for (const [userId, owned] of userKeys) {
    const labels = new Set<string>();
    for (const key of owned.filter((row) => !row.revoked)) {
      if (key.status === "active" && key.plan && PAID_PLANS.has(key.plan)) {
        paid.add(userId);
        labels.add("active_paid_plan");
      } else if (key.status === "trialing" && key.source === "stripe") {
        stripeTrial.add(userId);
        labels.add("stripe_trial");
      } else if (key.status === "active" && key.plan === "free") {
        if (key.trialExpiresAt && Date.parse(key.trialExpiresAt) > nowMs) {
          reverseTrial.add(userId);
          labels.add("reverse_trial");
        } else labels.add("free");
      } else if (key.status === "past_due") labels.add("past_due");
      else if (key.status === "unpaid") labels.add("unpaid");
      else if (key.status === "canceled") labels.add("canceled");
      else labels.add("unknown");
    }
    currentStates.set(userId, labels);
  }
  if (users.length > DISPLAY_LIMIT) notes.push(`Only the latest ${DISPLAY_LIMIT} all-time registration rows are displayed; complete-source totals include all fetched accounts.`);
  if (windowFeedback.length > DISPLAY_LIMIT) notes.push(`Only the latest ${DISPLAY_LIMIT} feedback rows are displayed; complete-source totals include the full fetched period.`);
  if (!keysComplete) notes.push("Current billing state and registration-to-key conversion are unavailable because key coverage is incomplete.");
  const registrations: AdminRegistration[] = users.slice(0, DISPLAY_LIMIT).map((user) => ({
    id: user.id, email: user.email, createdAt: user.createdAt, verified: user.verified, lastSignInAt: user.lastSignInAt,
    keyCount: keysComplete ? (userKeys.get(user.id)?.length ?? 0) : null,
    billingStates: keysComplete ? [...(currentStates.get(user.id) ?? [])] : ["unknown"],
  }));
  const eventCount = (type: string): number | null => eventsComplete ? windowEvents.filter((event) => event.type === type).length : null;
  return {
    generatedAt: now.toISOString(), days,
    sources: { registrations: auth.coverage, keys: keys.coverage, events: events.coverage, feedback: feedbackSource.coverage },
    summary: {
      totalRegistrations: authComplete ? users.length : null,
      verifiedRegistrations: authComplete ? users.filter((user) => user.verified).length : null,
      unverifiedRegistrations: authComplete ? users.filter((user) => !user.verified).length : null,
      registrationsInPeriod: authComplete ? cohort.length : null,
      verifiedInPeriod: authComplete ? cohort.filter((user) => user.verified).length : null,
      unverifiedInPeriod: authComplete ? cohort.filter((user) => !user.verified).length : null,
      keysCreatedInPeriod: keysComplete ? keys.rows.filter((key) => inPeriod(key.createdAt, sinceMs, nowMs)).length : null,
      checkoutSessionsInPeriod: eventsComplete && !missingCheckoutIds ? new Set(checkoutEvents.map((event) => event.sessionId)).size : null,
      activePaidPlanAccounts: authComplete && keysComplete ? paid.size : null,
      stripeTrialAccounts: authComplete && keysComplete ? stripeTrial.size : null,
      reverseTrialAccounts: authComplete && keysComplete ? reverseTrial.size : null,
      unclassifiedFeedbackInPeriod: feedbackComplete ? windowFeedback.filter((row) => row.classification === "unclassified").length : null,
      qaFeedbackInPeriod: feedbackComplete ? windowFeedback.filter((row) => row.classification === "qa").length : null,
      paymentVerification: "not_reconciled",
    },
    funnel: {
      registrations: authComplete ? cohort.length : null,
      withKeys: authComplete && keysComplete ? cohort.filter((user) => userKeys.has(user.id)).length : null,
      connected: authComplete && keysComplete && eventsComplete ? connected.size : null,
      published: authComplete && keysComplete && eventsComplete ? published.size : null,
    },
    activity: {
      landingViews: eventCount("lp_view"), landingCtaClicks: eventCount("lp_cta_click"),
      signupViews: eventCount("signup_view"), signupSubmitAttempts: eventCount("start_account_submit"), checkoutClicks: eventCount("signup_checkout_click"),
      connectionEvents: eventCount("connection_created"), publishSuccessEvents: eventCount("publish_succeeded"),
      publishAcceptedEvents: eventCount("publish_accepted"), fanoutCompletedEvents: eventCount("fanout_completed"),
    },
    registrations, feedback: windowFeedback.slice(0, DISPLAY_LIMIT), notes,
  };
}

function complete<T>(source: SourceResult<T>): boolean { return source.coverage.status === "available"; }
function inPeriod(iso: string, since: number, now: number): boolean { const value = Date.parse(iso); return value >= since && value <= now; }

type ReadSourceOptions<T> = {
  base: string; path: string; auth?: boolean; query?: Record<string, string>;
  headers: Record<string, string>; fetchImpl: typeof fetch; parse: ParseRow<T>;
};
async function readSource<T extends { id: string }>(options: ReadSourceOptions<T>): Promise<SourceResult<T>> {
  const rows = new Map<string, T>();
  let total: number | null = null;
  let warning: string | null = null;
  let finished = false;
  let received = false;
  let offset = 0;
  const deadline = Date.now() + SOURCE_TIMEOUT_MS;
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Source time limit reached.");
      const url = new URL(options.path, `${options.base}/`);
      for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, value);
      if (options.auth) {
        url.searchParams.set("page", String(page));
        url.searchParams.set("per_page", String(PAGE_SIZE));
      } else {
        url.searchParams.set("offset", String(offset));
        url.searchParams.set("limit", String(PAGE_SIZE));
      }
      const result = await boundedJson(url, options.headers, options.fetchImpl, Math.min(REQUEST_TIMEOUT_MS, remaining));
      const body = options.auth ? record(result.value)?.users : result.value;
      if (!Array.isArray(body) || body.length > PAGE_SIZE) throw new Error("Source returned an invalid page.");
      received = true;
      const count = options.auth ? countHeader(result.headers.get("x-total-count")) ?? countValue(record(result.value)?.total) : contentRangeCount(result.headers.get("content-range"));
      if (count !== null) {
        if (total !== null && count !== total) warning = "Source changed during pagination; totals are unavailable.";
        total = count;
      }
      for (const raw of body) {
        const parsed = options.parse(raw);
        if (parsed) {
          if (rows.has(parsed.id)) warning = "Repeated source IDs were observed; totals are unavailable.";
          rows.set(parsed.id, parsed);
        }
        else warning = "Some source records could not be safely interpreted; totals are unavailable.";
      }
      const nextHeader = options.auth ? hasNextLink(result.headers.get("link")) : null;
      const nextBody = options.auth ? record(result.value)?.next_page : undefined;
      const bodyHasNext = typeof nextBody === "number" ? nextBody > page : null;
      const offsetEnd = offset + body.length;
      const hasNext = nextHeader ?? bodyHasNext ?? (total !== null ? offsetEnd < total : body.length === PAGE_SIZE);
      if (!hasNext) {
        if (total !== null && offsetEnd < total) throw new Error("Source pagination was incomplete.");
        finished = true; break;
      }
      if (body.length === 0) throw new Error("Source pagination was incomplete.");
      offset = offsetEnd;
    }
    if (!finished) warning = "Source row limit reached; displayed records are partial and totals are unavailable.";
    else if (total !== null && rows.size !== total) warning = "Source totals do not match the fetched records; totals are unavailable.";
    return { rows: [...rows.values()], coverage: { status: finished && !warning ? "available" : "partial", fetched: rows.size, total, warning } };
  } catch (error) {
    const safeMessage = error instanceof SafeSourceError ? error.message : error instanceof Error && ["Source time limit reached.", "Source returned an invalid page.", "Source pagination was incomplete."].includes(error.message) ? error.message : "Source could not be read.";
    return { rows: [...rows.values()], coverage: { status: received ? "partial" : "unavailable", fetched: rows.size, total, warning: `${safeMessage} Totals are unavailable.` } };
  }
}

class SafeSourceError extends Error {}
async function boundedJson(url: URL, headers: Record<string, string>, fetchImpl: typeof fetch, timeout: number): Promise<{ value: unknown; headers: Headers }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new SafeSourceError("Source request timed out.")); }, timeout);
  });
  const request = (async (): Promise<{ value: unknown; headers: Headers }> => {
    const response = await fetchImpl(url, { method: "GET", headers, signal: controller.signal, redirect: "error", cache: "no-store" });
    if (!response.ok) { await response.body?.cancel(); throw new SafeSourceError(`Source request failed (HTTP ${response.status}).`); }
    const declared = countHeader(response.headers.get("content-length"));
    if (declared !== null && declared > MAX_RESPONSE_BYTES) { await response.body?.cancel(); throw new SafeSourceError("Source response exceeded the size limit."); }
    if (!response.body) throw new SafeSourceError("Source returned an empty response.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let length = 0;
    let text = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new SafeSourceError("Source response exceeded the size limit."); }
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
      try { return { value: JSON.parse(text) as unknown, headers: response.headers }; }
      catch { throw new SafeSourceError("Source returned invalid JSON."); }
    } finally { reader.releaseLock(); }
  })();
  try { return await Promise.race([request, limit]); }
  finally { if (timer) clearTimeout(timer); controller.abort(); }
}

function record(value: unknown): JsonRecord | null { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null; }
function text(value: unknown, max = 512): string | null { return typeof value === "string" && value.length > 0 && value.length <= max ? value : null; }
function timestamp(value: unknown): string | null { const string = text(value, 100); return string && Number.isFinite(Date.parse(string)) ? string : null; }
function countValue(value: unknown): number | null { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null; }
function countHeader(value: string | null): number | null { return value && /^\d+$/.test(value) ? countValue(Number(value)) : null; }
function contentRangeCount(value: string | null): number | null { return value ? countHeader(value.split("/")[1] ?? null) : null; }
function hasNextLink(value: string | null): boolean | null {
  if (!value) return null;
  return value.split(",").some((link) => /;\s*rel\s*=\s*"?next"?(?:\s|;|$)/.test(link));
}
function parseAuth(value: unknown): AuthRow | null {
  const row = record(value);
  if (!row) return null;
  const id = text(row.id, 128), createdAt = timestamp(row.created_at);
  if (!id || !createdAt) return null;
  return { id, email: text(row.email, 320), createdAt, verified: Boolean(timestamp(row.email_confirmed_at) ?? timestamp(row.confirmed_at)), lastSignInAt: timestamp(row.last_sign_in_at), deleted: Boolean(row.deleted_at), anonymous: row.is_anonymous === true };
}
function parseKey(value: unknown): KeyRow | null {
  const row = record(value);
  if (!row) return null;
  const id = text(row.id, 128), createdAt = timestamp(row.created_at);
  if (!id || !createdAt) return null;
  return { id, userId: text(row.user_id, 128), createdAt, revoked: Boolean(row.revoked_at), fingerprint: text(row.key_fingerprint, 256), plan: text(row.plan, 32), status: text(row.status, 32), source: text(row.source, 32), trialExpiresAt: timestamp(row.trialExpiresAt) };
}
function parseEvent(value: unknown): EventRow | null {
  const row = record(value);
  if (!row) return null;
  const id = text(row.id, 128), occurredAt = timestamp(row.occurred_at), type = text(row.event_type, 64);
  if (!id || !occurredAt || !type) return null;
  return { id, occurredAt, type, keyId: text(row.api_key_id, 256), fingerprint: text(row.api_key_fingerprint, 256), recordId: text(row.apiKeyRecordId, 128), sessionId: text(row.sessionId), source: text(row.source, 64) };
}
function parseFeedback(value: unknown, qaIds: ReadonlySet<string> | undefined): AdminFeedback | null {
  const row = record(value);
  if (!row) return null;
  const id = text(row.id, 128), ownerUserId = text(row.owner_user_id, 128), createdAt = timestamp(row.created_at), category = text(row.category, 32), page = text(row.page, 32), message = text(row.message, 4000);
  if (!id || !ownerUserId || !createdAt || !category || !["bug", "idea", "other"].includes(category) || !message) return null;
  if (row.page !== null && row.page !== undefined && (!page || !["setup", "publishing", "posts", "inbox", "connections", "keys", "settings", "other"].includes(page))) return null;
  return { id, ownerUserId, category, message, contactEmail: text(row.contact_email, 254), page, createdAt, classification: qaIds?.has(id) ? "qa" : "unclassified" };
}
