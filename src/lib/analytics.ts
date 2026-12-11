import { writeOperationalLog } from './operational-log.js';
// Fire-and-forget analytics event writer. Same shape as error-log: never
// throws, never blocks request path. Writes to public.analytics_events via
// Supabase REST. No-op when supabase env not configured.

export type AnalyticsEvent = {
  eventType: string;
  /** Durable public.api_keys primary key, when the request resolved one. */
  apiKeyId?: string;
  /** Stable HMAC identity used to join OAuth and connection-scoped events. */
  apiKeyFingerprint?: string;
  userEmail?: string;
  properties?: Record<string, unknown>;
  occurredAt?: Date;
};

export type Analytics = {
  isConfigured(): boolean;
  record(event: AnalyticsEvent): void;
};

export type AnalyticsEnv = {
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  fetchImpl?: typeof fetch;
};

const noopAnalytics: Analytics = {
  isConfigured: () => false,
  record: () => {
    /* no-op when supabase not configured */
  },
};

export function createAnalytics(env: AnalyticsEnv): Analytics {
  if (!env.supabaseUrl || !env.supabaseServiceRoleKey) {
    return noopAnalytics;
  }

  const baseUrl = env.supabaseUrl.replace(/\/$/, "");
  const fetchImpl = env.fetchImpl ?? fetch;
  const serviceRoleKey = env.supabaseServiceRoleKey;

  return {
    isConfigured: () => true,
    record(event) {
      const row = {
        event_type: event.eventType,
        api_key_id: event.apiKeyId ?? null,
        api_key_fingerprint: event.apiKeyFingerprint ?? null,
        user_email: event.userEmail ?? null,
        properties: event.properties ?? {},
        ...(event.occurredAt
          ? { occurred_at: event.occurredAt.toISOString() }
          : {}),
      };

      fetchImpl(`${baseUrl}/rest/v1/analytics_events`, {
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
            writeOperationalLog('error', 'analytics_write_failed', { status: response.status });
            void response.body?.cancel().catch(() => {});
          }
        })
        .catch((err: unknown) => {
          writeOperationalLog('error', 'analytics_network_error_while_recording_event');
        });
    },
  };
}
