import {guardedPublishDispatch} from "../lib/guarded-publish-dispatch.js";
import { createHash } from "node:crypto";
import { Router, type Response } from "express";
import type { PublishResult, PublishRequest } from "../adapters/types.js";
import { strictCredentialExpired } from "../providers/strict-credential-refresh.js";
import type { Provider, StrictPublishTarget } from "../providers/types.js";
import type { StrictPublishBinding } from "../lib/runtime-store.js";
import { planLimitUpgradeFields } from "../lib/upgrade-links.js";
import { strictAcceptanceOwner, strictAcceptanceRequest } from "../lib/strict-publish-acceptance.js";
import { internalMusaTenant } from "../lib/internal-request.js";
import { strictLinkedInOwner, strictLinkedInRequest, strictLinkedInProvider } from "../lib/strict-linkedin-release.js";
import { checkPublishEntitlement, parsePublishRequest, resolvePublishConnection, type PublishRouterOptions } from "./publish.js";

/** Canonical JSON v1: sorted object keys; preserve arrays, strings, null and all values exactly. */
export function canonicalStrictBody(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalStrictBody).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalStrictBody((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
export function strictHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function strictReceipt(binding: StrictPublishBinding): Record<string, unknown> {
  const job = binding.job;
  const state = !job ? "manual_review"
    : job.status === "published" ? "published"
    : job.status === "queued" && job.providerPostId ? "accepted"
    : job.errorMessage === "strict_outcome_unknown" ? "unknown" : "manual_review";
  return {
    contract: "strict-v1", jobId: binding.jobId, state,
    automaticRetryAllowed: false,
    publicationConfirmed: state === "published",
    confirmationSource: state === "published" ? "provider_reported" : null,
    provider: job?.provider ?? null,
    providerPostId: job?.providerPostId ?? null,
    receiptDeleted: !job,
    usageAccounting: job?.strictUsageState ?? "manual_review",
    ...(job ? { createdAt: job.createdAt, updatedAt: job.updatedAt } : {}),
  };
}
function fail(response: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void {
  response.status(status).json({ ok: false, error: { code, message }, ...extra });
}
const allowedFields = new Set(["accountId", "connectionId", "platform", "text", "mediaUrls", "scheduledAt", "connectionVersion", "reviewedTarget", "pageId", "subject", "link"]);
const validKey = (key: unknown): key is string => typeof key === "string" && /^strict-v1:[A-Za-z0-9._:-]{1,118}$/.test(key);

export async function strictTargets(provider: Provider, credentials: Record<string, unknown>, connectionId: string): Promise<StrictPublishTarget[]> {
  const targets = provider.listStrictPublishTargets
    ? await provider.listStrictPublishTargets(structuredClone(credentials), connectionId)
    : [provider.resolveStrictPublishTarget?.(credentials)].filter((t): t is StrictPublishTarget => !!t);
  if (targets.length > 200 || targets.some((t) => !t.id || t.id.length > 512 || !provider.descriptor.capabilities.platforms.includes(t.platform))) throw new Error("Invalid targets");
  return targets;
}

export function createStrictPublishRouter(options: PublishRouterOptions): Router {
  const router = Router();
  const store = options.runtimeStore;
  const available = () => store.strictPublishDurable === true && !!store.claimStrictPublish && !!store.getStrictPublish && !!store.finishStrictPublish && !!store.markStrictUsageRecorded;
  router.use("/v1/publish/strict", (_request, response, next) => { response.set("Cache-Control", "no-store"); next(); });
  router.get("/v1/publish/strict/capabilities", (request, response) => {
    const linkedinOnly = options.strictPublishEnabled !== true &&
      !strictAcceptanceOwner(options.strictPublishAcceptance, request.apiKeyRecordId) &&
      strictLinkedInOwner(options.strictPublishLinkedInWorkspaces, request.apiKeyRecordId, request.mcpInternalGrant ? internalMusaTenant(request) : undefined);
    response.json({ ok: true, contract: "strict-v1", enabled: (options.strictPublishEnabled === true || strictAcceptanceOwner(options.strictPublishAcceptance, request.apiKeyRecordId) || strictLinkedInOwner(options.strictPublishLinkedInWorkspaces, request.apiKeyRecordId, request.mcpInternalGrant ? internalMusaTenant(request) : undefined)) && available(),
      scope: "immediate_single_owned_connection", requestKeyRetention: "no_automatic_expiry",
      providers: (options.providerRegistry?.list() ?? []).map((p) => ({ provider: p.id, platforms: p.capabilities.platforms,
        supported: (!linkedinOnly || strictLinkedInProvider(p.id)) && p.configured && !!p.capabilities.strictPublish && !!options.providerRegistry?.get(p.id)?.publishStrictPost,
        capability: p.capabilities.strictPublish ?? null,
        limitation: p.capabilities.strictPublish ? "One adapter invocation; no exactly-once provider delivery or lookup without receipt guarantee." : "Adapter not audited for strict-v1; legacy publishing is outside this contract." })) });
  });
  router.get("/v1/publish/strict/connections/:connectionId/target", async (request, response) => {
    if (!request.apiKeyRecordId || !request.apiKeyFingerprint) return fail(response, 403, "durable_api_key_required", "A stored API key is required.");
    if (!options.connectionsStore?.listManyWithCredentials) return fail(response, 503, "strict_store_unavailable", "Atomic owned connection snapshots are required.");
    try {
      const id = String(request.params.connectionId);
      // One scoped read pairs authority, version, label and credentials even
      // before strict dispatch is enabled. Never fall back to ownerless reads.
      const snapshots = await options.connectionsStore.listManyWithCredentials([request.apiKeyFingerprint]);
      const connection = snapshots.find((candidate) => candidate.id === id && candidate.status === "active" && candidate.apiKeyId === request.apiKeyFingerprint);
      if (!connection) return fail(response, 404, "connection_not_found", "Active owned connection not found.");
      if (strictCredentialExpired(connection.credentials)) return fail(response, 409, "strict_authorization_expired", "Reconnect this account, then review its destination again. Nothing was posted.");
      const provider = options.providerRegistry?.get(connection.provider);
      if (!provider?.descriptor.configured || !provider.descriptor.capabilities.strictPublish || !provider.resolveStrictPublishTarget) {
        return fail(response, 422, "strict_target_unsupported", "This provider does not expose strict destination discovery.");
      }
      const credentials = connection.credentials;
      const target = provider.resolveStrictPublishTarget(credentials);
      if (!target) return fail(response, 422, "strict_target_unresolved", "Stored connection does not resolve to a publishable author.");
      response.json({ ok: true, contract: "strict-v1", connectionId: id, connectionVersion: connection.updatedAt,
        provider: provider.descriptor.id, platform: target.platform, target: { kind: target.kind, id: target.id, label: connection.handle } });
    } catch {
      fail(response, 503, "strict_store_unavailable", "Destination discovery failed. Nothing was posted.");
    }
  });
  router.get("/v1/publish/strict/connections/:connectionId/targets", async (request, response) => {
    if (!request.apiKeyRecordId || !request.apiKeyFingerprint) return fail(response, 403, "durable_api_key_required", "A stored API key is required.");
    if (!options.connectionsStore?.listManyWithCredentials) return fail(response, 503, "strict_store_unavailable", "Owned snapshots are required.");
    try {
      const snapshots = await options.connectionsStore.listManyWithCredentials([request.apiKeyFingerprint]);
      const connection = snapshots.find((c) => c.id === String(request.params.connectionId) && c.status === "active" && c.apiKeyId === request.apiKeyFingerprint);
      if (!connection) return fail(response, 404, "connection_not_found", "Active owned connection not found.");
      if (strictCredentialExpired(connection.credentials)) return fail(response, 409, "strict_authorization_expired", "Reconnect this account, then review its destination again. Nothing was posted.");
      const provider = options.providerRegistry?.get(connection.provider);
      if (!provider?.descriptor.configured || !provider.descriptor.capabilities.strictPublish || !provider.publishStrictPost) return fail(response, 422, "strict_target_unsupported", "Reviewed publishing is not available for this provider.");
      const targets = await strictTargets(provider, connection.credentials, connection.id);
      response.json({ ok: true, contract: "strict-v1", connectionId: connection.id, connectionVersion: connection.updatedAt,
        provider: provider.descriptor.id, targets: targets.map((t) => ({ ...t, label: t.label ?? connection.handle })) });
    } catch { fail(response, 503, "strict_target_unavailable", "Targets could not be checked. Nothing was posted."); }
  });
  router.get("/v1/publish/strict/requests/by-key", async (request, response) => {
    if (!request.apiKeyRecordId) return fail(response, 403, "durable_api_key_required", "A stored API key is required.");
    if (!validKey(request.headers["idempotency-key"])) return fail(response, 400, "invalid_request_key", "Use strict-v1: followed by 1-118 ASCII letters, digits, dot, underscore, colon or hyphen.");
    if (!available()) return fail(response, 503, "strict_store_unavailable", "Durable strict storage is required.");
    try {
      const binding = await store.getStrictPublish!(request.apiKeyRecordId, strictHash(request.headers["idempotency-key"] as string));
      if (!binding) return fail(response, 404, "strict_request_not_found", "No request binding exists for this owner and key.");
      response.json({ ok: true, receipt: strictReceipt(binding) });
    } catch {
      fail(response, 503, "strict_store_unavailable", "Lookup failed; this is not evidence that the request is absent. Retry lookup with the same key.");
    }
  });
  router.post("/v1/publish/strict", async (request, response) => {
    if (request.body && typeof request.body === "object" && Object.hasOwn(request.body,"firstComment")) return fail(response,400,"first_comment_shape_unsupported","Automatic first comments are not supported by strict publishing.");
    const owner = request.apiKeyRecordId;
    if (!owner || !request.apiKeyFingerprint) return fail(response, 403, "durable_api_key_required", "A stored API key is required.");
    const key = request.headers["idempotency-key"];
    if (!validKey(key)) return fail(response, 400, "invalid_request_key", "Idempotency-Key must be strict-v1: followed by 1-118 ASCII letters, digits, dot, underscore, colon or hyphen.");
    const musaTenant = request.mcpInternalGrant ? internalMusaTenant(request) : undefined;
    if (options.strictPublishEnabled !== true && !strictAcceptanceOwner(options.strictPublishAcceptance, owner) && !strictLinkedInOwner(options.strictPublishLinkedInWorkspaces, owner, musaTenant)) return fail(response, 503, "strict_publish_disabled", "Strict publishing is not enabled.");
    if (!available() || !options.apiKeyStore) return fail(response, 503, "strict_store_unavailable", "Durable strict storage and entitlement checks are required.");
    const body = request.body as Record<string, unknown> | undefined;
    const parsed = parsePublishRequest(body);
    if (!parsed.ok) return fail(response, 400, "invalid_request", parsed.message);
    if(options.publishQuota?.enabled&&parsed.value.platform==="pinterest")return fail(response,503,"guarded_pinterest_unavailable","Guarded Pinterest publishing is not available.");
    if (!body || Object.keys(body).some((field) => !allowedFields.has(field)) ||
      (body.scheduledAt !== undefined && body.scheduledAt !== null) ||
      typeof body.connectionId !== "string" || body.connectionId !== body.accountId) {
      return fail(response, 400, "strict_shape_unsupported", "Use one explicit owned connection (accountId = connectionId), immediate scheduling (null or omitted), and documented fields only. No fanout, dry-run or provider override.");
    }
    const keyHash = strictHash(key);
    const bodyHash = strictHash(canonicalStrictBody(body));
    const releaseAllowed = (provider?: string) => options.strictPublishEnabled === true ||
      strictAcceptanceRequest(options.strictPublishAcceptance, owner, keyHash, bodyHash, body) ||
      strictLinkedInRequest(options.strictPublishLinkedInWorkspaces, owner, body, musaTenant, provider);
    if (!releaseAllowed()) return fail(response, 503, "strict_publish_disabled", "Strict publishing is not enabled for this request.");
    let binding: StrictPublishBinding | undefined;
    const reply = (value: StrictPublishBinding, replay: boolean) => {
      if (value.bodyHash !== bodyHash) return fail(response, 409, "idempotency_conflict", "This owner and request key are bound to a different canonical body.");
      response.status(202).json({ ok: true, replay, receipt: strictReceipt(value) });
    };
    try {
      // A failed read never becomes permission to create a new dispatch.
      binding = await store.getStrictPublish!(owner, keyHash);
      if (binding) return reply(binding, true);
      if(options.publishQuota?.enabled&&options.publishQuota.allowDispatch===false)return fail(response,503,"publish_guard_held","New publishing is paused; existing receipts remain available.");
      const resolved = await resolvePublishConnection(request, parsed.value, options.connectionsStore);
      if (resolved.kind !== "found" || resolved.connection.status !== "active") return fail(response, 404, "connection_not_found", "Active owned connection not found.");
      if (body.connectionVersion !== resolved.connection.updatedAt) return fail(response, 409, "connection_version_changed", "Refresh the owned connection and review its destination before a new request.");
      const credentials = await options.connectionsStore!.getCredentials(resolved.connection.id);
      if (!credentials) return fail(response, 404, "connection_not_found", "Active owned connection not found.");
      if (strictCredentialExpired(credentials)) return fail(response, 409, "strict_authorization_expired", "Reconnect this account, then review its destination again. Nothing was posted.");
      const provider = options.providerRegistry?.resolve(parsed.value.platform, resolved.connection.provider);
      const capability = provider?.descriptor.capabilities.strictPublish;
      if (!provider || !provider.publishStrictPost || !capability || capability.version !== "strict-v1") return fail(response, 422, "strict_provider_unsupported", "This provider does not support strict-v1. Do not fall back to legacy publishing.");
      const mediaCount = parsed.value.mediaUrls?.length ?? 0;
      if (mediaCount < capability.minMedia || mediaCount > capability.maxMedia) return fail(response, 400, "strict_media_unsupported", `Provider requires ${capability.minMedia}-${capability.maxMedia} media URLs.`);
      if (body.pageId !== undefined && !["meta", "pinterest", "reddit"].includes(provider.descriptor.id)) return fail(response, 400, "strict_page_unsupported", "This provider has no reviewed page override.");
      const reviewedTarget = body.reviewedTarget as { kind?: unknown; id?: unknown } | undefined;
      if (reviewedTarget !== undefined && (!reviewedTarget || typeof reviewedTarget !== "object" || Array.isArray(reviewedTarget) ||
        Object.keys(reviewedTarget).some((k) => !["kind", "id"].includes(k)) || typeof reviewedTarget.kind !== "string" || typeof reviewedTarget.id !== "string")) return fail(response, 400, "strict_target_invalid", "Review the exact native target.");
      if (!["linkedin", "linkedin-pages", "instagram"].includes(provider.descriptor.id) && !reviewedTarget) return fail(response, 400, "strict_target_required", "This provider needs an exact reviewed target.");
      if (reviewedTarget) {
        const targets = await strictTargets(provider, credentials, resolved.connection.id);
        if (!targets.some((t) => t.platform === parsed.value.platform && t.kind === reviewedTarget.kind && t.id === reviewedTarget.id && t.pageId === parsed.value.pageId)) return fail(response, 409, "strict_target_changed", "Refresh and review the native destination.");
      }
      if (body.link !== undefined && provider.descriptor.id !== "pinterest") return fail(response, 400, "strict_link_unsupported", "A reviewed destination link is supported only for Pinterest.");
      if (body.subject !== undefined && (provider.descriptor.id !== "pinterest" || typeof body.subject !== "string" || !body.subject.trim() || body.subject.length > 100)) return fail(response, 400, "strict_subject_invalid", "Pinterest titles must be reviewed and at most 100 characters.");
      if (provider.descriptor.id === "pinterest" && !body.subject) return fail(response, 400, "strict_subject_required", "Review an explicit Pinterest title.");
      const publishRequest: PublishRequest = { ...parsed.value, provider: provider.descriptor.id,
        ...(reviewedTarget ? { reviewedTarget: reviewedTarget as {kind: string; id: string} } : {}) };
      const entitlement = await checkPublishEntitlement(request, publishRequest, options.apiKeyStore);
      if (!entitlement.ok) return fail(response, entitlement.status, entitlement.code, entitlement.message, planLimitUpgradeFields(entitlement));
      if (publishRequest.platform === "twitter") {
        if (!options.xUsageStore) return fail(response, 503, "x_usage_unavailable", "X allowance checks are unavailable. Nothing was posted.");
        const allowance = await options.xUsageStore.check(owner, publishRequest.text);
        if (!allowance.ok) {
          // An overlapping same-key request may already have reserved this credit.
          // Preserve authoritative receipt recovery instead of asking it to buy again.
          const existing = await store.getStrictPublish!(owner, keyHash);
          if (existing) return reply(existing, true);
          return fail(response, allowance.status, allowance.code, allowance.message);
        }
      }
      if (!releaseAllowed(provider.descriptor.id)) return fail(response, 503, "strict_publish_disabled", "Strict publishing is not enabled for this request.");
      const claim = await store.claimStrictPublish!(owner, keyHash, bodyHash, publishRequest, {
        ownerFingerprint: request.apiKeyFingerprint, updatedAt: resolved.connection.updatedAt, credentials,
      });
      binding = claim;
      if (!claim.claimed) return reply(claim, true);
      if (claim.bodyHash !== bodyHash || !claim.job?.strictPublish || claim.job.apiKeyId !== owner) throw new Error("Invalid strict claim");
      if(options.publishQuota?.enabled){
        const guarded=await guardedPublishDispatch({quota:options.publishQuota,scope:{keyId:owner,keyFingerprint:request.apiKeyFingerprint,ownerId:request.apiKeyOwnerUserId??null,jobId:claim.jobId,kind:"strict",commandKey:null,platform:publishRequest.platform},immutableRequest:body,request:publishRequest,xUsageStore:options.xUsageStore,beforeSend:()=>releaseAllowed(provider.descriptor.id),send:async()=>{const receipt=await provider.publishStrictPost!(publishRequest,credentials);if(receipt.provider!==provider.descriptor.id)throw Error("invalid_provider_receipt");return receipt;}});
        if(!guarded.accepted){return response.status(202).json({ok:false,jobId:claim.jobId,receipt:strictReceipt(claim),...(guarded.quota?{quota:guarded.quota}:{}),error:{code:guarded.code,message:"This operation is held. Look up its original request key; no automatic retry was made."}});}
        let job=claim.job;
        try {job=await store.finishStrictPublish!(claim.jobId,guarded.result);}catch{}
        // The shared accept RPC, not an unkeyed counter/marker pair, owns accounting.
        return response.status(202).json({...guarded.result,jobId:claim.jobId,receipt:strictReceipt({...claim,job}),...(guarded.quota?{quota:guarded.quota}:{})});
      }
      // The existing atomic X reservation must succeed before any native effect.
      // Use the permanent claimed job identity; replay never reserves again.
      if (publishRequest.platform === "twitter") {
        const reservation = await options.xUsageStore!.reserve({ apiKeyId: owner, reservationId: claim.jobId, text: publishRequest.text });
        if (!reservation.ok) {
          const job = await store.finishStrictPublish!(claim.jobId);
          return fail(response, reservation.status, reservation.code, reservation.message, {receipt: strictReceipt({...claim, job})});
        }
        if (reservation.reservationId !== claim.jobId) throw new Error("Invalid X usage reservation");
      }
      // This is the ONLY dispatch. No retry helper, reclaim, background dispatch or fallback.
      if (!releaseAllowed(provider.descriptor.id)) {
        const job = await store.finishStrictPublish!(claim.jobId);
        return reply({ ...claim, job }, false);
      }
      let result: PublishResult;
      try {
        result = await provider.publishStrictPost(publishRequest, credentials);
        if (result.ok !== true || result.provider !== provider.descriptor.id || typeof result.providerPostId !== "string" || !result.providerPostId.trim() || result.providerPostId.length > 512 || !["published", "queued"].includes(result.status)) throw new Error("Invalid provider receipt");
      } catch {
        // Never store raw provider errors (may contain credentials or authored data).
        const job = await store.finishStrictPublish!(claim.jobId);
        return reply({ ...claim, job }, false);
      }
      let job = await store.finishStrictPublish!(claim.jobId, result);
      // The durable manual_review marker predates dispatch. An ambiguous accounting
      // response must never be retried automatically or rewrite delivery truth.
      try {
        if (publishRequest.platform === "twitter") await options.xUsageStore!.commit(claim.jobId);
        const accounting = options.apiKeyStore.recordPublishJobSuccess ? await options.apiKeyStore.recordPublishJobSuccess(owner,publishRequest.platform,claim.jobId) : await options.apiKeyStore.recordPublishSuccess(owner, publishRequest.platform);
        if (accounting.ok) job = await store.markStrictUsageRecorded!(claim.jobId);
      } catch {
        // Keep the durable manual_review marker; no raw provider/accounting errors.
      }
      return reply({ ...claim, job }, false);
    } catch {
      // The durable claim may have committed despite a lost DB response. Never try again here.
      response.status(503).json({ ok: false, error: { code: "strict_store_unavailable", message: "Outcome cannot be safely reported. Look up this same request key; do not submit a new key." },
        ...(binding ? { receipt: strictReceipt(binding) } : {}) });
    }
  });
  return router;
}
