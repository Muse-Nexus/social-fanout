import { Router, type Request, type Response } from "express";
import {
  isOutboundWebhookEvent,
  publicWebhook,
  type OutboundWebhookEvent,
  type OutboundWebhookStore,
} from "../lib/outbound-webhooks.js";
import { isSafePublicUrl } from "../lib/ssrf.js";

export type OutboundWebhooksRouterOptions = {
  store: OutboundWebhookStore;
};

function requireApiKeyFingerprint(
  request: Request,
  response: Response,
): string | undefined {
  const id = request.apiKeyFingerprint;
  if (id) return id;
  response.status(401).json({
    ok: false,
    error: { code: "unauthorized", message: "A valid API key is required." },
  });
  return undefined;
}

export function createOutboundWebhooksRouter(
  options: OutboundWebhooksRouterOptions,
): Router {
  const router = Router();

  router.get("/v1/webhooks", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const rows = await options.store.list(apiKeyId);
      response.json({
        ok: true,
        webhooks: rows.map(publicWebhook),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/v1/webhooks", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const url = typeof body.url === "string" ? body.url.trim() : "";
      const rawEvents = Array.isArray(body.events) ? body.events : [];

      if (!url || !/^https:\/\//i.test(url)) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "`url` must be an https:// URL.",
          },
        });
        return;
      }

      if (!isSafePublicUrl(url, { protocols: ["https:"] })) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message:
              "`url` must be a public https:// address; private, loopback, and internal hosts are not allowed.",
          },
        });
        return;
      }

      const events: OutboundWebhookEvent[] = rawEvents.filter(isOutboundWebhookEvent);
      if (events.length === 0) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message:
              "`events` must include at least one supported publish, comment, or message event.",
          },
        });
        return;
      }

      const created = await options.store.create({ apiKeyId, url, events });
      // Return the plaintext secret ONCE on creation. Subsequent GETs return only the preview.
      response.status(201).json({
        ok: true,
        webhook: publicWebhook(created),
        secret: created.secret,
      });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/v1/webhooks/:id", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const ok = await options.store.delete(request.params.id, apiKeyId);
      if (!ok) {
        response.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Webhook not found." },
        });
        return;
      }
      response.json({ ok: true, deleted: true });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
