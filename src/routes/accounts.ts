import { Router } from "express";
import type { SocialPublisherAdapter } from "../adapters/types.js";

export function createAccountsRouter(adapter: SocialPublisherAdapter): Router {
  const router = Router();

  router.get("/v1/accounts", async (_request, response, next) => {
    try {
      const accounts = await adapter.listAccounts();
      response.json({ ok: true, accounts });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
