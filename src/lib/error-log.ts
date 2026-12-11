import { writeOperationalLog } from './operational-log.js';
// Fire-and-forget error logger that writes to the public.error_log table.
// Never throws and never blocks the request path — failures are logged to
// stderr only. Intended to be wired into route catch blocks and webhook
// failure handlers so an external triage agent (or the dashboard) can see
// unresolved production errors at a glance.

export type ErrorSeverity = "warn" | "error" | "critical";

export type ErrorLogEntry = {
  source: string;
  severity?: ErrorSeverity;
  endpoint?: string;
  apiKeyId?: string;
  provider?: string;
  errorCode?: string;
  message?: string;
  payload?: unknown;
};

export type ErrorLogger = {
  isConfigured(): boolean;
  record(entry: ErrorLogEntry): void;
};

export type ErrorLoggerEnv = {
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  fetchImpl?: typeof fetch;
};

const noopLogger: ErrorLogger = {
  isConfigured: () => false,
  record: () => {
    /* no-op when supabase not configured */
  },
};

export function createErrorLogger(env: ErrorLoggerEnv): ErrorLogger {
  if (!env.supabaseUrl || !env.supabaseServiceRoleKey) {
    return noopLogger;
  }

  const baseUrl = env.supabaseUrl.replace(/\/$/, "");
  const fetchImpl = env.fetchImpl ?? fetch;
  const serviceRoleKey = env.supabaseServiceRoleKey;

  return {
    isConfigured: () => true,
    record(entry) {
      const row = {
        source: entry.source,
        severity: entry.severity ?? "error",
        endpoint: entry.endpoint ?? null,
        api_key_id: entry.apiKeyId ?? null,
        provider: entry.provider ?? null,
        error_code: entry.errorCode ?? null,
        message: entry.message ?? null,
        payload: entry.payload ?? null,
      };

      fetchImpl(`${baseUrl}/rest/v1/error_log`, {
        method: "POST",
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify([row]),
      })
        .then((response) => {
          if (!response.ok) {
            writeOperationalLog('error', 'error_log_write_failed', { status: response.status });
            void response.body?.cancel().catch(() => {});
          }
        })
        .catch((err: unknown) => {
          writeOperationalLog('error', 'error_log_network_error_while_recording_error');
        });
    },
  };
}
