import {
  openAiAdsConversionErrorMessage,
  safeOpenAiAdsConversionLimit,
  type OpenAiAdsConversionAttempt,
  type OpenAiAdsConversionRecord,
  type OpenAiAdsConversionStatus,
  type OpenAiAdsConversionStore,
} from "./openai-ads-conversion-store.js";

type SupabaseOpenAiAdsConversionStoreOptions = {
  url?: string;
  serviceRoleKey?: string;
  fetchImpl?: typeof fetch;
};

type ConversionRow = {
  event_id: string;
  conversion_id: string;
  conversion_type: string;
  status: OpenAiAdsConversionStatus;
  attempt_count: number;
  validation_only: boolean;
  plan_id: string | null;
  amount: number | null;
  currency: string | null;
  has_oppref: boolean;
  last_http_status: number | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  delivered_at: string | null;
};

export function createSupabaseOpenAiAdsConversionStore(
  options: SupabaseOpenAiAdsConversionStoreOptions,
): OpenAiAdsConversionStore {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = required(options.url, "SUPABASE_URL").replace(/\/$/, "");
  const serviceRoleKey = required(
    options.serviceRoleKey,
    "SUPABASE_SERVICE_ROLE_KEY",
  );

  return {
    async startAttempt(input) {
      const existing = await getRow(
        baseUrl,
        serviceRoleKey,
        input.eventId,
        fetchImpl,
      );
      if (
        existing?.status === "delivered" ||
        existing?.status === "validated" ||
        existing?.status === "processing"
      ) {
        return { action: "skip", record: fromRow(existing) };
      }

      const now = new Date().toISOString();
      const row: ConversionRow = {
        event_id: input.eventId,
        conversion_id: input.conversionId,
        conversion_type: input.conversionType,
        status: "processing",
        attempt_count: (existing?.attempt_count ?? 0) + 1,
        validation_only: input.validationOnly,
        plan_id: input.planId ?? null,
        amount: input.amount ?? null,
        currency: input.currency ?? null,
        has_oppref: input.hasOppref,
        last_http_status: null,
        error_message: null,
        created_at: existing?.created_at ?? now,
        updated_at: now,
        delivered_at: null,
      };
      const saved = await upsertRow(
        baseUrl,
        serviceRoleKey,
        row,
        fetchImpl,
      );
      return { action: "deliver", record: fromRow(saved) };
    },

    async markDelivered(eventId, httpStatus, validationOnly) {
      const now = new Date().toISOString();
      const row = await patchRow(
        baseUrl,
        serviceRoleKey,
        eventId,
        {
          status: validationOnly ? "validated" : "delivered",
          validation_only: validationOnly,
          last_http_status: httpStatus,
          error_message: null,
          updated_at: now,
          delivered_at: now,
        },
        fetchImpl,
      );
      return fromRow(row);
    },

    async markFailed(eventId, httpStatus, error) {
      const row = await patchRow(
        baseUrl,
        serviceRoleKey,
        eventId,
        {
          status: "failed",
          last_http_status: httpStatus,
          error_message: openAiAdsConversionErrorMessage(error),
          updated_at: new Date().toISOString(),
          delivered_at: null,
        },
        fetchImpl,
      );
      return fromRow(row);
    },

    async list(limit = 50) {
      const endpoint = new URL(
        `${baseUrl}/rest/v1/openai_ads_conversion_events`,
      );
      endpoint.searchParams.set("select", "*");
      endpoint.searchParams.set("order", "updated_at.desc");
      endpoint.searchParams.set(
        "limit",
        String(safeOpenAiAdsConversionLimit(limit)),
      );
      const response = await fetchImpl(endpoint, {
        headers: headers(serviceRoleKey),
      });
      return (await jsonResponse<ConversionRow[]>(
        response,
        "list OpenAI Ads conversion events",
      )).map(fromRow);
    },
  };
}

async function getRow(
  baseUrl: string,
  key: string,
  eventId: string,
  fetchImpl: typeof fetch,
): Promise<ConversionRow | undefined> {
  const endpoint = new URL(`${baseUrl}/rest/v1/openai_ads_conversion_events`);
  endpoint.searchParams.set("select", "*");
  endpoint.searchParams.set("event_id", `eq.${eventId}`);
  endpoint.searchParams.set("limit", "1");
  const response = await fetchImpl(endpoint, { headers: headers(key) });
  const rows = await jsonResponse<ConversionRow[]>(
    response,
    "read OpenAI Ads conversion event",
  );
  return rows[0];
}

async function upsertRow(
  baseUrl: string,
  key: string,
  row: ConversionRow,
  fetchImpl: typeof fetch,
): Promise<ConversionRow> {
  const endpoint = `${baseUrl}/rest/v1/openai_ads_conversion_events?on_conflict=event_id`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      ...headers(key),
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify([row]),
  });
  const rows = await jsonResponse<ConversionRow[]>(
    response,
    "upsert OpenAI Ads conversion event",
  );
  return requiredRow(rows[0]);
}

async function patchRow(
  baseUrl: string,
  key: string,
  eventId: string,
  patch: Partial<ConversionRow>,
  fetchImpl: typeof fetch,
): Promise<ConversionRow> {
  const endpoint = new URL(`${baseUrl}/rest/v1/openai_ads_conversion_events`);
  endpoint.searchParams.set("event_id", `eq.${eventId}`);
  const response = await fetchImpl(endpoint, {
    method: "PATCH",
    headers: {
      ...headers(key),
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(patch),
  });
  const rows = await jsonResponse<ConversionRow[]>(
    response,
    "update OpenAI Ads conversion event",
  );
  return requiredRow(rows[0]);
}

function headers(key: string): Record<string, string> {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
  };
}

async function jsonResponse<T>(
  response: Response,
  action: string,
): Promise<T> {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `${action} failed with ${response.status}: ${text.slice(0, 500)}`,
    );
  }
  return (text ? JSON.parse(text) : []) as T;
}

function fromRow(row: ConversionRow): OpenAiAdsConversionRecord {
  return {
    eventId: row.event_id,
    conversionId: row.conversion_id,
    conversionType: row.conversion_type,
    status: row.status,
    attemptCount: row.attempt_count,
    validationOnly: row.validation_only,
    planId: row.plan_id,
    amount: row.amount,
    currency: row.currency,
    hasOppref: row.has_oppref,
    lastHttpStatus: row.last_http_status,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at,
  };
}

function requiredRow(row: ConversionRow | undefined): ConversionRow {
  if (!row) {
    throw new Error("Supabase did not return an OpenAI Ads conversion row.");
  }
  return row;
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
