import { Router } from "express";
import type { SocialPublisherAdapter } from "../../adapters/types.js";

export function createChannelsRouter(adapter: SocialPublisherAdapter): Router {
  const router = Router();

  router.get("/", async (_req, res, next) => {
    try {
      const accounts = await adapter.listAccounts();
      const channels = accounts.map((account) => ({
        id: account.id,
        platform: account.platform,
        displayName: account.displayName,
        status: account.status
      }));

      res.json({ ok: true, channels });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
