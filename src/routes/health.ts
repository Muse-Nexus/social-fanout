import { Router } from "express";

export type HealthCheck = {
  name: string;
  check: () => Promise<void> | void;
};

export type HealthRouterOptions = {
  readinessChecks?: HealthCheck[];
  timeoutMs?: number;
};

type HealthCheckResult = {
  ok: boolean;
  durationMs: number;
  error?: string;
};

const defaultTimeoutMs = 2_000;

export function createHealthRouter(options: HealthRouterOptions = {}): Router {
  const router = Router();
  const readinessChecks = options.readinessChecks ?? [];
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;

  router.get("/health", (_request, response) => {
    response.json({
      ok: true,
      service: "social-publisher-api",
      status: "live",
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  router.get("/health/ready", async (_request, response) => {
    const checks = Object.fromEntries(
      await Promise.all(
        readinessChecks.map(async (healthCheck) => [
          healthCheck.name,
          await runHealthCheck(healthCheck, timeoutMs),
        ]),
      ),
    ) as Record<string, HealthCheckResult>;
    const ok = Object.values(checks).every((check) => check.ok);

    response.status(ok ? 200 : 503).json({
      ok,
      service: "social-publisher-api",
      status: ok ? "ready" : "degraded",
      timestamp: new Date().toISOString(),
      checks,
    });
  });

  return router;
}

async function runHealthCheck(
  healthCheck: HealthCheck,
  timeoutMs: number,
): Promise<HealthCheckResult> {
  const startedAt = Date.now();
  try {
    await withTimeout(Promise.resolve(healthCheck.check()), timeoutMs);
    return { ok: true, durationMs: Date.now() - startedAt };
  } catch (error) {
    return {
      ok: false,
      durationMs: Date.now() - startedAt,
      error: safeHealthError(error),
    };
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Health check timed out.")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function safeHealthError(error: unknown): string {
  if (!(error instanceof Error)) return "Health check failed.";
  if (error.message === "Health check timed out.") return error.message;
  return "Health check failed.";
}
