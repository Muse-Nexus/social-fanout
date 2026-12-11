import { Router, type Request } from "express";
import type {
  ApiKeyCreateMetadata,
  ApiKeyListItem,
  ApiKeyPlanId,
  ApiKeyStore,
} from "../../lib/api-key-store.js";
import {
  fingerprintApiKey,
  trialFieldsForNewKey,
} from "../../lib/api-key-store.js";
import type { Analytics } from "../../lib/analytics.js";
import { normalizeAttribution } from "../../lib/attribution.js";
import { renderKeyDeliveryEmail, type Mailer } from "../../lib/mailer.js";

const MAX_ACTIVE_KEYS_PER_USER = 5;

const PLAN_RANK: Record<ApiKeyPlanId, number> = {
  free: 0,
  starter: 1,
  builder: 2,
  pro: 3,
  scale: 4,
};

export type ApiKeysRouterOptions = {
  apiKeyStore: ApiKeyStore;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  mailer?: Mailer;
  analytics?: Analytics;
  dashboardUrl?: string;
};

export function createApiKeysRouter(
  apiKeyStoreOrOptions: ApiKeyStore | ApiKeysRouterOptions,
): Router {
  const options: ApiKeysRouterOptions =
    typeof apiKeyStoreOrOptions === "object" &&
    "apiKeyStore" in apiKeyStoreOrOptions
      ? apiKeyStoreOrOptions
      : { apiKeyStore: apiKeyStoreOrOptions as ApiKeyStore };
  const { apiKeyStore } = options;

  const supabaseAuthEnabled = Boolean(
    options.supabaseUrl && options.supabaseServiceRoleKey,
  );
  const authUserUrl = supabaseAuthEnabled
    ? `${options.supabaseUrl!.replace(/\/$/, "")}/auth/v1/user`
    : undefined;
  const serviceRoleKey = options.supabaseServiceRoleKey;

  async function resolveUser(
    req: Request,
  ): Promise<{ id: string; email?: string } | undefined> {
    if (!authUserUrl || !serviceRoleKey) return undefined;
    const authHeader = req.header("authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return undefined;
    const token = authHeader.slice("Bearer ".length);
    // Only validate Supabase JWTs (which begin with `eyJ`). API keys (spk_…) skip here.
    if (!token.startsWith("eyJ")) return undefined;
    try {
      const response = await fetch(authUserUrl, {
        method: "GET",
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${token}`,
        },
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as {
        id?: string;
        email?: string;
      } | null;
      if (!body || typeof body.id !== "string") return undefined;
      return {
        id: body.id,
        ...(typeof body.email === "string" ? { email: body.email } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async function resolveAuth(
    req: Request,
  ): Promise<
    { userId?: string; email?: string; hasApiKey: boolean } | undefined
  > {
    const user = await resolveUser(req);
    if (user) {
      return {
        userId: user.id,
        ...(user.email ? { email: user.email } : {}),
        hasApiKey: Boolean(req.apiKeyFingerprint),
      };
    }
    // A Supabase user session is the required credential for managing API keys.
    // When Supabase auth is configured (production / multi-tenant), a bare API
    // key must NOT authorize key management — otherwise list/create/revoke run
    // with an undefined user scope and would expose or mutate every tenant's
    // keys. Only fall back to API-key auth in single-tenant dev/test mode where
    // Supabase auth is not configured.
    if (supabaseAuthEnabled) return undefined;
    if (!req.apiKeyFingerprint) return undefined;
    return { hasApiKey: true };
  }

  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const a = await resolveAuth(req);
      if (!a) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      const keys = await apiKeyStore.list(a.userId);
      res.json({
        keys,
        keyLimit: a.userId ? MAX_ACTIVE_KEYS_PER_USER : null,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/", async (req, res, next) => {
    try {
      const { name, attribution: rawAttribution } = req.body as {
        name?: string;
        attribution?: unknown;
      };
      const attribution = normalizeAttribution(rawAttribution);
      if (!name || name.trim() === "") {
        res.status(400).json({ error: "name is required" });
        return;
      }

      const a = await resolveAuth(req);
      if (!a) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      const now = new Date().toISOString();
      const existingKeys = a.userId
        ? await apiKeyStore.list(a.userId)
        : [];
      if (
        a.userId &&
        existingKeys.length >= MAX_ACTIVE_KEYS_PER_USER
      ) {
        res.status(429).json({
          error: "key_limit_exceeded",
          message: `You can have at most ${MAX_ACTIVE_KEYS_PER_USER} active API keys. Revoke one before creating another.`,
          activeKeys: existingKeys.length,
          limit: MAX_ACTIVE_KEYS_PER_USER,
        });
        return;
      }
      const created = await apiKeyStore.create(name, a.userId, {
        billing: await billingForNewDashboardKey(
          req,
          existingKeys,
          a.userId,
          apiKeyStore,
          now,
        ),
        ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
      });

      // Funnel parity: measure key creation and deliver the key by email so
      // signed-in free users get the same onboarding as paid checkout. Both are
      // best-effort and never block or fail the response.
      options.analytics?.record({
        eventType: "key_created",
        // Keep the durable row identity and the stable connection/OAuth join
        // identity separate. Neither value contains the plaintext API key.
        apiKeyId: created.id,
        apiKeyFingerprint: fingerprintApiKey(created.key),
        ...(a.email ? { userEmail: a.email } : {}),
        properties: {
          apiKeyRecordId: created.id,
          plan: created.billing?.plan ?? "free",
          source: "dashboard",
          ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
        },
      });
      if (a.email && options.mailer?.isConfigured()) {
        const rendered = renderKeyDeliveryEmail({
          email: a.email,
          apiKey: created.key,
          keyName: created.name,
          plan: created.billing?.plan ?? "free",
          ...(created.billing?.trialExpiresAt
            ? { trialExpiresAt: created.billing.trialExpiresAt }
            : {}),
          ...(options.dashboardUrl
            ? { dashboardUrl: options.dashboardUrl }
            : {}),
        });
        void options.mailer
          .send({
            to: a.email,
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
          })
          .catch((emailError: unknown) => {
            console.error(
              "[dashboard] key delivery email failed",
              emailError instanceof Error
                ? emailError.message
                : String(emailError),
            );
          });
      }

      res.status(201).json(created);
    } catch (error) {
      next(error);
    }
  });

  router.delete("/:id", async (req, res, next) => {
    try {
      const a = await resolveAuth(req);
      if (!a) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      const confirmed =
        req.query.confirm === "true" || req.query.confirm === "1";
      if (!confirmed && a.userId) {
        const existingKeys = await apiKeyStore.list(a.userId);
        const target = existingKeys.find((k) => k.id === req.params.id);
        if (target) {
          const billing = target.billing;
          const isBillingLinked =
            billing.source === "stripe" || billing.source === "internal";
          const isActiveBilling =
            isBillingLinked && billing.status === "active";
          const isOnlyKey = existingKeys.length === 1;
          if (isActiveBilling || isOnlyKey) {
            res.status(409).json({
              error: "revoke_requires_confirmation",
              message:
                (isActiveBilling
                  ? "This key has an active billing-linked or internal plan. "
                  : "This is your only active API key. ") +
                "Revoking it disables integrations using this key and may make its connections and history inaccessible. It does not cancel billing or scheduled jobs. Re-send DELETE with ?confirm=true to proceed.",
              billing,
              isOnlyKey,
              isActiveBilling,
            });
            return;
          }
        }
      }
      const deleted = await apiKeyStore.revoke(req.params.id, a.userId);
      if (!deleted) {
        res.status(404).json({ error: "key not found" });
        return;
      }

      res.json({ deleted: true });
    } catch (error) {
      next(error);
    }
  });

  // Owner-only view of a key's plaintext from its sealed copy. POST so the
  // secret never lands in a URL, history entry or shared cache.
  router.post("/:id/reveal", async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      const a = await resolveAuth(req);
      if (!a) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      if (!apiKeyStore.revealOwnedKey) {
        res.status(503).json(KEY_REVEAL_DISABLED);
        return;
      }
      const result = await apiKeyStore.revealOwnedKey(a.userId, req.params.id);
      if (result.status === "not_found") {
        res.status(404).json({ error: "key not found" });
        return;
      }
      if (result.status === "disabled") {
        res.status(503).json(KEY_REVEAL_DISABLED);
        return;
      }
      if (result.status === "not_stored") {
        res.status(409).json({
          error: "key_not_viewable_yet",
          message:
            "This key was created before key viewing was turned on. It becomes viewable after its next API request, or after you paste it once under Key settings.",
        });
        return;
      }
      console.info("[dashboard] api key viewed", {
        apiKeyId: req.params.id,
        ...(a.userId ? { userId: a.userId } : {}),
      });
      res.json({ id: req.params.id, key: result.key });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

const KEY_REVEAL_DISABLED = {
  error: "key_viewing_unavailable",
  message: "Key viewing is not turned on for this deployment.",
} as const;

function billingForNewDashboardKey(
  req: Request,
  existingKeys: ApiKeyListItem[],
  userId: string | undefined,
  apiKeyStore: ApiKeyStore,
  updatedAt: string,
): Promise<ApiKeyCreateMetadata["billing"]> {
  return resolveBilling();

  async function resolveBilling(): Promise<ApiKeyCreateMetadata["billing"]> {
    const billing = req.apiKeyBilling;
    // The presented key may copy its paid identity (plan and Stripe
    // customer/subscription ids) only onto a key for the same owner. Auth
    // resolves a plaintext x-api-key with no owner check while the user comes
    // from the Bearer session, so a key owned by another account, or by no
    // account, must never pass its billing to the signed-in caller: the copy
    // would keep the Stripe ids (and the Billing Portal) after the original
    // key is revoked. Ownerless keys include internal comp keys and paid keys
    // bought before checkout required sign-in; an operator sets their owner
    // after verifying the buyer, and from then on this inheritance applies.
    // Single-tenant mode has no users: every key and the caller are ownerless.
    const presentedKeyBelongsToCaller =
      userId === undefined
        ? !req.apiKeyOwnerUserId
        : req.apiKeyOwnerUserId === userId;
    if (
      billing &&
      presentedKeyBelongsToCaller &&
      inheritableOwnerBilling(billing)
    ) {
      return {
        plan: billing.plan,
        status: billing.status,
        source: billing.source,
        updatedAt,
        ...(billing.checkoutSessionId
          ? { checkoutSessionId: billing.checkoutSessionId }
          : {}),
        ...(billing.stripeCustomerId
          ? { stripeCustomerId: billing.stripeCustomerId }
          : {}),
        ...(billing.stripeSubscriptionId
          ? { stripeSubscriptionId: billing.stripeSubscriptionId }
          : {}),
      };
    }

    const inheritedListItem = bestActiveBilling(existingKeys);
    if (inheritedListItem && userId) {
      const fullRecord = await apiKeyStore.getOwnedRecord(
        userId,
        inheritedListItem.id,
      );
      if (fullRecord && inheritableOwnerBilling(fullRecord.billing)) {
        const b = fullRecord.billing;
        return {
          plan: b.plan,
          status: b.status,
          source: b.source,
          updatedAt,
          ...(b.stripeCustomerId
            ? { stripeCustomerId: b.stripeCustomerId }
            : {}),
          ...(b.stripeSubscriptionId
            ? { stripeSubscriptionId: b.stripeSubscriptionId }
            : {}),
        };
      }
    }

    // Reverse trial: a user's first free key gets a 7-day all-platforms window
    // (then it falls back to the free plan's limits automatically). Granted only
    // when the user has no active keys AND has NEVER had a trial before —
    // including on a now-revoked key, so revoking and recreating can't farm a
    // fresh window. Inherited/paid billing above never reaches here, so paid
    // keys never get a trial.
    const eligibleForTrial =
      existingKeys.length === 0 &&
      (userId === undefined ||
        !(await apiKeyStore.userHasUsedTrial(userId)));
    return {
      plan: "free",
      status: "active",
      source: "dashboard",
      updatedAt,
      ...(eligibleForTrial ? trialFieldsForNewKey(updatedAt) : {}),
    };
  }
}

// Dashboard-origin paid plans are existing server-granted owner plans, not
// reverse trials (which always retain plan=free). Never inherit a trial window,
// inactive plan or another owner's billing through a presented key.
function inheritableOwnerBilling(billing: ApiKeyListItem["billing"] & { trialStartedAt?: string }): boolean {
  return billing.status === "active" && billing.plan !== "free" &&
    (billing.source === "stripe" || billing.source === "internal" ||
      (billing.source === "dashboard" && !billing.trialStartedAt && !billing.trialExpiresAt));
}

function bestActiveBilling(
  keys: ApiKeyListItem[],
): ApiKeyListItem | undefined {
  let best: ApiKeyListItem | undefined;
  for (const key of keys) {
    const b = key.billing;
    if (!inheritableOwnerBilling(b)) continue;
    if (!best || PLAN_RANK[b.plan] > PLAN_RANK[best.billing.plan]) {
      best = key;
    }
  }
  return best;
}
