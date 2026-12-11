import type {OrdinaryTextCommentFeature} from '../lib/ordinary-text-comment.js';
import type {OrdinaryOwnedV2Feature} from '../lib/ordinary-owned-v2-feature.js';
import { Router } from "express";
import type { SocialPublisherAdapter } from "../adapters/types.js";
import type { ApiKeyStore } from "../lib/api-key-store.js";
import type { BillingEventStore } from "../lib/billing-event-store.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import type { RuntimeStore } from "../lib/runtime-store.js";
import type { Mailer } from "../lib/mailer.js";
import type { Analytics } from "../lib/analytics.js";
import { createApiKeysRouter } from "./routes/api-keys.js";
import { createConnectionsRouter } from "./routes/connections.js";
import { createPostsRouter } from "./routes/posts.js";
import { createJobsRouter } from "./routes/jobs.js";
import { logsRouter } from "./routes/logs.js";
import { createChannelsRouter } from "./routes/channels.js";
import { webhooksRouter } from "./routes/webhooks.js";
import { createBillingEventsRouter } from "./routes/billing-events.js";
import { createActivationRouter } from "./routes/activation.js";
import { isOperatorRequest, requireOperatorKey } from "./access.js";
import type { XUsageStore } from "../lib/x-usage-store.js";

const DASHBOARD_SECTIONS = [
  "api-keys",
  "connections",
  "channels",
  "posts",
  "jobs",
  "billing-events",
  "webhooks",
  "logs",
] as const;

/** Process-wide diagnostics with no owner column; static operator keys only. */
const OPERATOR_ONLY_SECTIONS: ReadonlySet<string> = new Set([
  "billing-events",
  "logs",
]);

export type DashboardRouterOptions = {
  ordinaryOwnedMediaV2?: OrdinaryOwnedV2Feature;
  ordinaryTextComments?: OrdinaryTextCommentFeature;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  billingEventStore?: BillingEventStore;
  mailer?: Mailer;
  analytics?: Analytics;
  dashboardUrl?: string;
  resolveUserId?: (bearerToken: string) => Promise<string | undefined>;
  xUsageStore?: XUsageStore;
};

export function createDashboardRouter(
  adapter: SocialPublisherAdapter,
  apiKeyStore: ApiKeyStore,
  runtimeStore: RuntimeStore,
  connectionsStore: ConnectionsStore,
  options: DashboardRouterOptions = {},
): Router {
  const router = Router();

  router.get("/", (_req, res) => res.redirect("/dashboard"));

  router.get("/summary", async (req, res, next) => {
    try {
      const xUsage =
        options.xUsageStore && req.apiKeyRecordId
          ? await options.xUsageStore.snapshot(req.apiKeyRecordId)
          : null;
      res.json({
        status: "ok",
        version: "1.0.0",
        billing: {
          keyId: req.apiKeyRecordId ?? null,
          billing: req.apiKeyBilling ?? {
            plan: "scale",
            status: "active",
            source: "legacy",
            updatedAt: new Date().toISOString(),
          },
          usage: req.apiKeyUsage ?? null,
          entitlements: req.apiKeyEntitlements ?? {
            plan: "scale",
            monthlyPublishLimit: null,
            platformTypeLimit: null,
            engagement: true,
          },
          ...(options.xUsageStore ? { xUsage } : {}),
        },
        sections: isOperatorRequest(req)
          ? [...DASHBOARD_SECTIONS]
          : DASHBOARD_SECTIONS.filter(
              (section) => !OPERATOR_ONLY_SECTIONS.has(section),
            ),
      });
    } catch (error) {
      next(error);
    }
  });

  router.use(
    "/api-keys",
    createApiKeysRouter({
      apiKeyStore,
      supabaseUrl: options.supabaseUrl,
      supabaseServiceRoleKey: options.supabaseServiceRoleKey,
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(options.analytics ? { analytics: options.analytics } : {}),
      ...(options.dashboardUrl ? { dashboardUrl: options.dashboardUrl } : {}),
    }),
  );
  router.use(
    "/connections",
    createConnectionsRouter(connectionsStore, {
      apiKeyStore,
      runtimeStore,
      ...(options.resolveUserId ? { resolveUserId: options.resolveUserId } : {}),
    }),
  );
  router.use(
    "/activation",
    createActivationRouter(
      options.analytics ? { analytics: options.analytics } : {},
    ),
  );
  router.use(
    "/posts",
    createPostsRouter(runtimeStore, {
      ordinaryOwnedMediaV2: options.ordinaryOwnedMediaV2,
      ordinaryTextComments: options.ordinaryTextComments,
      apiKeyStore,
      connectionsStore,
      ...(options.resolveUserId ? { resolveUserId: options.resolveUserId } : {}),
    }),
  );
  router.use(
    "/jobs",
    createJobsRouter(runtimeStore, {
      apiKeyStore,
      ...(options.resolveUserId ? { resolveUserId: options.resolveUserId } : {}),
    }),
  );
  // Operator gates run before the routers so a customer key gets the same 403
  // whether or not a billing event store is configured.
  router.use("/billing-events", requireOperatorKey);
  if (options.billingEventStore) {
    router.use(
      "/billing-events",
      createBillingEventsRouter(options.billingEventStore),
    );
  }
  router.use("/logs", requireOperatorKey, logsRouter);
  router.use("/channels", createChannelsRouter(adapter));
  router.use("/webhooks", webhooksRouter);

  return router;
}
