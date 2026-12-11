import { Router } from "express";
import type { PublishJob, RuntimeStore } from "../../lib/runtime-store.js";
import {
  collectOwnedApiKeyIds,
  isOperatorRequest,
  type OwnedKeyScopeDeps,
} from "../access.js";

/**
 * Customer view of one of their own jobs. The replay-only original request and
 * the internal usage receipt stay server-side.
 */
function toCustomerJob(job: PublishJob) {
  const {
    originalRequest: _originalRequest,
    publishUseReceipt: _publishUseReceipt,
    ...visible
  } = job;
  return visible;
}

export function createJobsRouter(
  runtimeStore: RuntimeStore,
  deps: OwnedKeyScopeDeps = {},
): Router {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 50, 200);

      // publish_jobs has every customer's rows. Only a static operator key may
      // read them unscoped; a stored customer key reads the jobs of the keys
      // it (and its signed-in owner) holds, and an empty scope reads nothing.
      let jobs: Array<PublishJob | ReturnType<typeof toCustomerJob>>;
      if (isOperatorRequest(req)) {
        jobs = await runtimeStore.listJobs(limit);
      } else {
        const apiKeyIds = await collectOwnedApiKeyIds(req, deps);
        jobs =
          apiKeyIds.length > 0
            ? (await runtimeStore.listJobs(limit, apiKeyIds)).map(toCustomerJob)
            : [];
      }

      res.json({
        ok: true,
        jobs,
        message: jobs.length > 0 ? undefined : "Publish jobs will appear here once you publish via /v1/publish."
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
