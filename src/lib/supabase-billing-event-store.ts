import type {
  BillingEventStore,
  BillingWebhookEventInput,
  BillingWebhookEventRecord,
  BillingWebhookEventStatus,
} from "./billing-event-store.js";
import { errorMessage, safeBillingEventLimit } from "./billing-event-store.js";

export type SupabaseBillingEventStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

type SupabaseBillingWebhookEventRow = {
  event_id: string;
  type: string;
  status: BillingWebhookEventStatus;
  affected_api_keys: number;
  error_message: string | null;
  received_at: string;
  processed_at: string | null;
  updated_at: string;
};

export function createSupabaseBillingEventStore(
  options: SupabaseBillingEventStoreOptions,
): BillingEventStore {
  const client = createRestClient(options);

  return {
    async startProcessing(input) {
      const existing = await findEvent(client, input.eventId);
      if (existing?.status === "processed") {
        return {
          action: "skip",
          reason: "processed",
          record: fromRow(existing),
        };
      }
      if (existing?.status === "processing") {
        return {
          action: "skip",
          reason: "processing",
          record: fromRow(existing),
        };
      }

      const now = new Date().toISOString();
      const row = toProcessingRow(input, existing, now);
      const rows = existing
        ? await client.request<SupabaseBillingWebhookEventRow[]>(
            "billing_webhook_events",
            {
              method: "PATCH",
              query: `event_id=eq.${encodeURIComponent(input.eventId)}&select=*`,
              body: row,
              prefer: "return=representation",
            },
          )
        : await client.request<SupabaseBillingWebhookEventRow[]>(
            "billing_webhook_events",
            {
              method: "POST",
              query: "select=*",
              body: [row],
              prefer: "return=representation",
            },
          );

      return {
        action: "process",
        record: fromRow(ensureSingle(rows, input.eventId)),
      };
    },

    async markProcessed(eventId, affectedApiKeys) {
      const now = new Date().toISOString();
      const rows = await client.request<SupabaseBillingWebhookEventRow[]>(
        "billing_webhook_events",
        {
          method: "PATCH",
          query: `event_id=eq.${encodeURIComponent(eventId)}&select=*`,
          body: {
            status: "processed",
            affected_api_keys: affectedApiKeys,
            error_message: null,
            processed_at: now,
            updated_at: now,
          },
          prefer: "return=representation",
        },
      );
      return fromRow(ensureSingle(rows, eventId));
    },

    async markFailed(eventId, error) {
      const now = new Date().toISOString();
      const rows = await client.request<SupabaseBillingWebhookEventRow[]>(
        "billing_webhook_events",
        {
          method: "PATCH",
          query: `event_id=eq.${encodeURIComponent(eventId)}&select=*`,
          body: {
            status: "failed",
            error_message: errorMessage(error),
            processed_at: null,
            updated_at: now,
          },
          prefer: "return=representation",
        },
      );
      return fromRow(ensureSingle(rows, eventId));
    },

    async list(limit = 50) {
      const rows = await client.request<SupabaseBillingWebhookEventRow[]>(
        "billing_webhook_events",
        {
          method: "GET",
          query: `select=*&order=received_at.desc&limit=${safeBillingEventLimit(limit)}`,
        },
      );
      return rows.map(fromRow);
    },
  };
}

function toProcessingRow(
  input: BillingWebhookEventInput,
  existing: SupabaseBillingWebhookEventRow | undefined,
  now: string,
): SupabaseBillingWebhookEventRow {
  return {
    event_id: input.eventId,
    type: input.type,
    status: "processing",
    affected_api_keys: existing?.affected_api_keys ?? 0,
    error_message: null,
    received_at: existing?.received_at ?? input.receivedAt ?? now,
    processed_at: null,
    updated_at: now,
  };
}

function fromRow(
  row: SupabaseBillingWebhookEventRow,
): BillingWebhookEventRecord {
  return {
    eventId: row.event_id,
    type: row.type,
    status: row.status,
    affectedApiKeys: row.affected_api_keys,
    errorMessage: row.error_message,
    receivedAt: row.received_at,
    processedAt: row.processed_at,
    updatedAt: row.updated_at,
  };
}

async function findEvent(
  client: RestClient,
  eventId: string,
): Promise<SupabaseBillingWebhookEventRow | undefined> {
  const rows = await client.request<SupabaseBillingWebhookEventRow[]>(
    "billing_webhook_events",
    {
      method: "GET",
      query: `select=*&event_id=eq.${encodeURIComponent(eventId)}&limit=1`,
    },
  );
  return rows[0];
}

function ensureSingle(
  rows: SupabaseBillingWebhookEventRow[],
  eventId: string,
): SupabaseBillingWebhookEventRow {
  const [row] = rows;
  if (!row) {
    throw new Error(`Billing webhook event not found: ${eventId}`);
  }
  return row;
}

function createRestClient(options: SupabaseBillingEventStoreOptions) {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(
    table: string,
    requestOptions: {
      method: "GET" | "POST" | "PATCH";
      query?: string;
      body?: unknown;
      prefer?: string;
    },
  ): Promise<T> {
    const query = requestOptions.query ? `?${requestOptions.query}` : "";
    const response = await fetchImpl(`${baseUrl}/rest/v1/${table}${query}`, {
      method: requestOptions.method,
      headers: {
        apikey: options.serviceRoleKey,
        Authorization: `Bearer ${options.serviceRoleKey}`,
        "Content-Type": "application/json",
        ...(requestOptions.prefer ? { Prefer: requestOptions.prefer } : {}),
      },
      body:
        requestOptions.body === undefined
          ? undefined
          : JSON.stringify(requestOptions.body),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const detail = errorText ? `: ${errorText}` : "";
      throw new Error(
        `Supabase ${requestOptions.method} ${table} failed: ${response.status}${detail}`,
      );
    }

    if (response.status === 204) {
      return [] as T;
    }

    return (await response.json()) as T;
  }

  return { request };
}

type RestClient = ReturnType<typeof createRestClient>;
