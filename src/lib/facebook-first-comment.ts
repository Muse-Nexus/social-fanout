/** Preparatory contract only: not wired to HTTP, publishing or a production worker. */
import { createHash } from "node:crypto";
import type { Connection } from "./connections-store.js";
import type { PublishJob } from "./runtime-store.js";
import {
  hasActiveFacebookEngagementGrant,
  parseFacebookEngagementConnectionCredentials,
} from "../providers/facebook-engagement.js";

export type FirstCommentIntent = {
  id: string;
  apiKeyRecordId: string;
  jobId: string;
  commentsConnectionId: string;
  text: string;
  /** Set only by an authenticated, explicit review; never inferred from post text. */
  reviewedAt: string;
};
export type FirstCommentContext = {
  /** Authoritative key lookup; record id and fingerprint are NOT interchangeable. */
  key: { id: string; fingerprint: string; active: boolean; engagementAllowed: boolean };
  intent: FirstCommentIntent;
  job: PublishJob;
  connection: Connection;
};
export type FirstCommentPlan = {
  intentId: string;
  ownerId: string;
  jobId: string;
  connectionId: string;
  pageId: string;
  postId: string;
  text: string;
  fingerprint: string;
};
export class FirstCommentBlocked extends Error {
  constructor(readonly code: string) { super(code); this.name = "FirstCommentBlocked"; }
}
function block(code: string): never { throw new FirstCommentBlocked(code); }

/** Pure, fail-closed validation over server-loaded state. Does not fetch or publish. */
export function planFacebookFirstComment(
  context: FirstCommentContext,
  expected: { ownerId: string; intentId: string },
  now = Date.now(),
): FirstCommentPlan {
  const { key, intent, job, connection } = context;
  if (!expected.ownerId || !expected.intentId || !key.id || !key.fingerprint ||
      key.id !== expected.ownerId || intent.apiKeyRecordId !== key.id ||
      intent.id !== expected.intentId || job.apiKeyId !== key.id || intent.jobId !== job.id ||
      connection.apiKeyId !== key.fingerprint || connection.id !== intent.commentsConnectionId) {
    block("first_comment_scope_mismatch");
  }
  if (!key.active || !key.engagementAllowed) block("first_comment_entitlement_required");
  const reviewed = Date.parse(intent.reviewedAt);
  if (!Number.isFinite(now) || !Number.isFinite(reviewed) || reviewed > now ||
      !intent.text.trim() || intent.text.length > 2_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(intent.text)) {
    block("first_comment_review_required");
  }
  if (job.platform !== "facebook" || job.provider !== "meta" || job.status !== "published" ||
      !job.providerPostId || !/^\d+_\d+$/u.test(job.providerPostId)) {
    block("first_comment_confirmed_facebook_post_required");
  }
  // Require the original explicitly selected Page. Never guess a default Page or accept caller URLs.
  const pageId = job.originalRequest?.pageId;
  if (!pageId || !/^\d+$/u.test(pageId) || job.providerPostId.split("_")[0] !== pageId) {
    block("first_comment_page_mismatch");
  }
  if (connection.provider !== "facebook_comments" || connection.status !== "active") {
    block("first_comment_comments_grant_required");
  }
  const credentials = parseFacebookEngagementConnectionCredentials(connection.credentials);
  if (!hasActiveFacebookEngagementGrant(credentials, "comments", now) ||
      !credentials?.pages.some(page => page.id === pageId && page.accessToken.trim())) {
    block("first_comment_comments_grant_required");
  }
  const canonical = [key.id, intent.id, job.id, job.providerPostId, pageId,
    connection.id, connection.updatedAt, intent.reviewedAt, intent.text];
  return {
    intentId: intent.id, ownerId: key.id, jobId: job.id, connectionId: connection.id,
    pageId, postId: job.providerPostId, text: intent.text,
    fingerprint: createHash("sha256").update(JSON.stringify(canonical)).digest("hex"),
  };
}

export type FirstCommentStatus = "claimed" | "confirmed" | "blocked" | "outcome_unknown";
export type FirstCommentAction = {
  id: string;
  ownerId: string;
  jobId: string;
  fingerprint: string;
  status: FirstCommentStatus;
};
export interface FirstCommentStore {
  /** Production implementation MUST durably load all rows in the authenticated owner scope. */
  loadContext(ownerId: string, intentId: string): Promise<FirstCommentContext | undefined>;
  /** Atomic UNIQUE(ownerId, jobId), committed BEFORE any provider effect. Never reclaims an attempt. */
  claim(plan: FirstCommentPlan): Promise<{ kind: "claimed" | "existing"; action: FirstCommentAction }>;
  /**
   * Must verify claim ownership and reload current key/job/intent/grant under a distributed
   * deletion/revocation barrier, holding it through effect. Return false without invoking effect
   * if the scope is unavailable. A local mutex alone is NOT a production implementation.
   */
  withCurrentScope(action: FirstCommentAction,
    effect: (current: FirstCommentContext) => Promise<void>): Promise<boolean>;
  /** Guarded update of the original claim; no raw provider payload or token may be persisted. */
  finish(action: FirstCommentAction, result: {
    status: Exclude<FirstCommentStatus, "claimed">;
    receiptFingerprint?: string;
  }): Promise<void>;
}
export type FirstCommentRunResult = {
  status: "disabled" | "unavailable" | "existing" | "confirmed" | "blocked" | "outcome_unknown";
};

/** No default fetch or storage: production remains disconnected until durable integration is reviewed. */
export async function runFacebookFirstComment(input: {
  enabled?: boolean;
  ownerId: string;
  intentId: string;
  store?: FirstCommentStore;
  send?: (input: { postId: string; text: string; pageAccessToken: string }) => Promise<{ id: string }>;
  now?: () => number;
}): Promise<FirstCommentRunResult> {
  if (input.enabled !== true) return { status: "disabled" };
  if (!input.store || !input.send) return { status: "unavailable" };
  const { store, send } = input;
  const expected = { ownerId: input.ownerId, intentId: input.intentId };
  const now = input.now ?? Date.now;
  const context = await store.loadContext(input.ownerId, input.intentId);
  if (!context) return { status: "blocked" };
  let plan: FirstCommentPlan;
  try { plan = planFacebookFirstComment(context, expected, now()); }
  catch (error) { if (error instanceof FirstCommentBlocked) return { status: "blocked" }; throw error; }
  const claim = await store.claim(plan);
  if (claim.kind !== "claimed") return { status: "existing" };
  const action = claim.action;
  if (!action.id || action.ownerId !== plan.ownerId || action.jobId !== plan.jobId ||
      action.fingerprint !== plan.fingerprint || action.status !== "claimed") {
    return { status: "blocked" };
  }
  let effectStarted = false;
  const outcome: { status: "confirmed" | "blocked" | "outcome_unknown" } = { status: "blocked" };
  let receiptFingerprint: string | undefined;
  try {
    const ran = await store.withCurrentScope(action, async current => {
      const fresh = planFacebookFirstComment(current, expected, now());
      if (fresh.fingerprint !== plan.fingerprint) block("first_comment_review_changed");
      const credentials = parseFacebookEngagementConnectionCredentials(current.connection.credentials)!;
      const page = credentials.pages.find(page => page.id === fresh.pageId)!;
      // Never call a publishing adapter. Only this separate, single comment effect is permitted.
      if (effectStarted) block("first_comment_duplicate_effect");
      effectStarted = true;
      const receipt = await send({ postId: fresh.postId, text: fresh.text, pageAccessToken: page.accessToken });
      if (!receipt || typeof receipt.id !== "string" || !/^\d+(?:_\d+)?$/u.test(receipt.id)) {
        throw new Error("first_comment_unconfirmed_receipt");
      }
      receiptFingerprint = createHash("sha256").update(receipt.id).digest("hex");
      outcome.status = "confirmed";
    });
    if (!ran) outcome.status = effectStarted ? "outcome_unknown" : "blocked";
  } catch {
    // Includes timeouts, uncertain transport, stale review and provider rejection. No retry path.
    outcome.status = effectStarted ? "outcome_unknown" : "blocked";
  }
  try { await store.finish(action, { status: outcome.status, ...(outcome.status === "confirmed" ? { receiptFingerprint } : {}) }); }
  catch { return { status: effectStarted ? "outcome_unknown" : "blocked" }; }
  return { status: outcome.status };
}
