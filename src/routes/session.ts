import { Router } from "express";
import type { Request, Response } from "express";

/**
 * GET /v1/session
 * Returns the authenticated user's identity.
 * Requires a valid Supabase JWT (set by createSupabaseUserAuth middleware).
 */
export function createSessionRouter(): Router {
  const router = Router();

  router.get("/v1/session", (request: Request, response: Response) => {
    if (!request.userId) {
      response.status(401).json({
        ok: false,
        error: { code: "unauthorized", message: "No active session." },
      });
      return;
    }

    response.json({
      ok: true,
      session: {
        userId: request.userId,
        email: request.userEmail ?? null,
      },
    });
  });

  return router;
}
