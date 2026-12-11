import { Router } from "express";
import type { CallLogStore } from "../lib/call-log.js";

export function createCallsRouter(store: CallLogStore): Router {
  const router = Router();

  router.get("/", (request, response) => {
    const fp = request.apiKeyFingerprint;
    if (!fp) {
      response.status(401).json({
        ok: false,
        error: { code: "unauthorized", message: "A valid API key is required." }
      });
      return;
    }

    const limit = Math.min(Number(request.query.limit ?? 50), 200);
    const onlyFailures = request.query.only === "failures" || request.query.failures === "true";

    const entries = store.list({ apiKeyFingerprint: fp, limit, onlyFailures });

    const total = entries.length;
    const failures = entries.filter((e) => !e.ok).length;
    const successes = total - failures;

    response.json({
      ok: true,
      summary: { total, successes, failures },
      calls: entries
    });
  });

  return router;
}
