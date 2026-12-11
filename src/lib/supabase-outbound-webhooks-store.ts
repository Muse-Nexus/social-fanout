import { randomBytes, randomUUID } from "node:crypto";
import {
  dedupeEvents,
  isOutboundWebhookEvent,
  type OutboundWebhook,
  type OutboundWebhookStore,
} from "./outbound-webhooks.js";

export type SupabaseOutboundWebhookStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

type Row = {
  id: string;
  api_key_id: string;
  url: string;
  events: string[];
  secret: string;
  secret_preview: string;
  active: boolean;
  created_at: string;
};

export function createSupabaseOutboundWebhookStore(
  options: SupabaseOutboundWebhookStoreOptions,
): OutboundWebhookStore {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function req<T>(
    method: "GET" | "POST" | "DELETE",
    query: string,
    body?: unknown,
    prefer?: string,
  ): Promise<T> {
    const response = await fetchImpl(
      `${baseUrl}/rest/v1/outbound_webhooks${query}`,
      {
        method,
        headers: {
          apikey: options.serviceRoleKey,
          Authorization: `Bearer ${options.serviceRoleKey}`,
          "Content-Type": "application/json",
          ...(prefer ? { Prefer: prefer } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Supabase ${method} outbound_webhooks failed (${response.status})`,
      );
    }
    if (response.status === 204) return [] as T;
    return (await response.json()) as T;
  }

  return {
    async create({ apiKeyId, url, events }) {
      const secret = `whsec_${randomBytes(24).toString("hex")}`;
      const row: Row = {
        id: `wh_${randomUUID()}`,
        api_key_id: apiKeyId,
        url,
        events: dedupeEvents(events),
        secret,
        secret_preview: `${secret.slice(0, 10)}…`,
        active: true,
        created_at: new Date().toISOString(),
      };
      const rows = await req<Row[]>(
        "POST",
        "?select=*",
        [row],
        "return=representation",
      );
      const created = rows[0];
      if (!created) throw new Error("Failed to create outbound webhook");
      return fromRow(created);
    },
    async list(apiKeyId) {
      const rows = await req<Row[]>(
        "GET",
        `?api_key_id=eq.${encodeURIComponent(apiKeyId)}&order=created_at.desc`,
      );
      return rows.map(fromRow);
    },
    async listByEvent(event) {
      const rows = await req<Row[]>(
        "GET",
        `?active=eq.true&events=cs.{${event}}`,
      );
      return rows.map(fromRow);
    },
    async delete(id, apiKeyId) {
      const rows = await req<Row[]>(
        "DELETE",
        `?id=eq.${encodeURIComponent(id)}&api_key_id=eq.${encodeURIComponent(apiKeyId)}&select=id`,
        undefined,
        "return=representation",
      );
      return rows.length > 0;
    },
  };
}

function fromRow(row: Row): OutboundWebhook {
  return {
    id: row.id,
    apiKeyId: row.api_key_id,
    url: row.url,
    events: row.events.filter(isOutboundWebhookEvent),
    secret: row.secret,
    secretPreview: row.secret_preview,
    active: row.active,
    createdAt: row.created_at,
  };
}
