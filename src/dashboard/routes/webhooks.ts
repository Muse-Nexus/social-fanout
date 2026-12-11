import { Router } from "express";

export const webhooksRouter = Router();

webhooksRouter.get("/", (_req, res) => {
  res.json({
    ok: true,
    webhooks: [],
    supportedEvents: ["post.queued", "post.published", "post.failed"],
    message: "Webhook delivery registration is planned for the next integration slice."
  });
});
