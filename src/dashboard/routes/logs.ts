import { Router } from "express";

// Rolling in-memory log store — max 500 entries
export const logStore: Array<{ ts: string; level: string; message: string; meta?: unknown }> = [];

export function log(level: "info" | "warn" | "error", message: string, meta?: unknown) {
  logStore.unshift({ ts: new Date().toISOString(), level, message, meta });
  if (logStore.length > 500) logStore.pop();
}

export const logsRouter = Router();

logsRouter.get("/", (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  res.json({ logs: logStore.slice(0, limit) });
});
