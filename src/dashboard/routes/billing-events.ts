import { Router } from "express";
import type { BillingEventStore } from "../../lib/billing-event-store.js";

export function createBillingEventsRouter(
  billingEventStore: BillingEventStore,
): Router {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 50, 200);
      const events = await billingEventStore.list(limit);
      res.json({
        ok: true,
        events,
        message:
          events.length > 0
            ? undefined
            : "Stripe billing webhook events will appear here after Stripe sends them.",
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
