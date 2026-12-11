import type { NextFunction, Request, Response } from "express";
import type { CallLogStore } from "../lib/call-log.js";
import { hintFor } from "../lib/call-log.js";

type Options = {
  store: CallLogStore;
  /** Paths to skip (regex). Defaults to /health and the dashboard static assets. */
  skip?: RegExp[];
};

const DEFAULT_SKIP = [/^\/health$/, /^\/dashboard/, /^\/v1\/calls/, /^\/v1\/webhooks\//];

export function createCallLogger(options: Options) {
  const skip = options.skip ?? DEFAULT_SKIP;

  return function callLogger(request: Request, response: Response, next: NextFunction): void {
    if (skip.some((re) => re.test(request.path))) {
      next();
      return;
    }

    const startedAt = Date.now();
    let captured: { code?: string; message?: string } = {};

    // Patch res.json to capture error code/message without buffering the body.
    const originalJson = response.json.bind(response);
    response.json = ((body: unknown) => {
      try {
        if (body && typeof body === "object") {
          const b = body as { ok?: boolean; error?: { code?: string; message?: string } };
          if (b.ok === false && b.error) {
            captured = { code: b.error.code, message: b.error.message };
          }
        }
      } catch {
        // ignore
      }
      return originalJson(body);
    }) as Response["json"];

    response.on("finish", () => {
      // Only log requests with an authenticated fingerprint OR explicit auth failures.
      const fp = request.apiKeyFingerprint ?? "anonymous";
      const status = response.statusCode;
      const ok = status < 400;
      const hint = hintFor({
        status,
        path: request.path,
        errorCode: captured.code,
        errorMessage: captured.message
      });

      options.store.record({
        apiKeyFingerprint: fp,
        method: request.method,
        path: request.path,
        status,
        durationMs: Date.now() - startedAt,
        ok,
        errorCode: captured.code,
        errorMessage: captured.message,
        hint
      });
    });

    next();
  };
}
