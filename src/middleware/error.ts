import { writeOperationalLog } from '../lib/operational-log.js';
import type { NextFunction, Request, Response } from "express";

export function errorHandler(
  error: unknown,
  _request: Request,
  response: Response,
  _next: NextFunction,
): void {
  writeOperationalLog('error', 'request_error');
  if (response.headersSent) {
    // The body is incomplete. Close the stream without forwarding private
    // exception text to Express's default stderr logger.
    response.destroy();
    return;
  }

  const message = error instanceof Error ? error.message : "Unexpected error";
  response.status(500).json({
    ok: false,
    error: {
      code: "internal_error",
      message,
    },
  });
}
