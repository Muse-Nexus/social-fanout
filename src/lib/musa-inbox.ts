import { createHash } from "node:crypto";
import { supportsOAuth, type ProviderRegistry } from "../providers/types.js";
import type { EngagementEvent, EngagementStore } from "./engagement-store.js";
import type {
  ConnectionsStore,
  PublicConnection,
} from "./connections-store.js";
import {
  hasActiveInstagramCommentsGrant,
  parseInstagramConnectionCredentials,
} from "../providers/instagram.js";
import {
  hasActiveInstagramMessagesGrant,
  parseInstagramMessagesConnectionCredentials,
} from "../providers/instagram-messages.js";
import {
  hasActiveFacebookEngagementGrant,
  parseFacebookEngagementConnectionCredentials,
  facebookMessagesReplyWindow,
} from "../providers/facebook-engagement.js";
import { instagramMessagesReplyWindow } from "./instagram-messages-send-store.js";
import {
  hasActiveTikTokCommentsGrant,
  parseTikTokCommentsConnectionCredentials,
} from "../providers/tiktok-comments.js";
export const MUSA_INBOX_PROVIDERS = [
  "facebook_comments",
  "facebook_messages",
  "instagram_comments",
  "instagram_messages",
  "tiktok_comments",
] as const;
export const MUSA_INBOX_REQUESTS = [
  {
    method: "GET",
    path: /^\/v1\/connections\/(facebook_comments|facebook_messages|instagram_comments|instagram_messages|tiktok_comments)\/start$/,
  },
  { method: "POST", path: /^\/v1\/inbox\/[0-9a-f-]{36}\/reply$/i },
] as const;
export type MusaInboxEvent = {
  id: string;
  provider: string;
  platform: string;
  kind: "comment" | "message" | "mention";
  author: string;
  text: string;
  receivedAt: string;
  status: string;
  connectionLabel: string;
  canReply: boolean;
  reason:
    | "ready"
    | "unsupported"
    | "account_unavailable"
    | "grant_required"
    | "window_closed"
    | "already_handled";
  repliedText: string | null;
  repliedAt: string | null;
};
export type MusaInboxReview = {
  event: MusaInboxEvent;
  text: string;
  digest: string;
  expiresAt: string;
};
export class MusaInboxError extends Error {
  constructor(readonly code: "request" | "changed" | "unavailable" | "off") {
    super(code);
  }
}
const fail = (code: MusaInboxError["code"]): never => {
  throw new MusaInboxError(code);
};
const safe = (v: unknown, n: number, fallback = "") =>
  typeof v === "string"
    ? v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").slice(0, n)
    : fallback;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function inboxReplyText(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    [...value].length > 1000 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
  )
    return fail("request");
  return value.trim();
}
export function createMusaInbox(options: {
  enabled: boolean;
  events: EngagementStore;
  connections: ConnectionsStore;
  registry?: ProviderRegistry;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  async function inspect(
    key: string,
    event: EngagementEvent,
    inventory?: PublicConnection[],
    cache?: Map<string, Record<string, unknown> | undefined>,
  ): Promise<{ publicEvent: MusaInboxEvent; snapshot: unknown }> {
    const owned = inventory ?? (await options.connections.list(key));
    if (owned.length > 200) return fail("unavailable");
    const connection = owned.find(
      (c) => c.id === event.connectionId && c.status === "active",
    );
    let reason: MusaInboxEvent["reason"] = "unsupported";
    if (event.status !== "new") reason = "already_handled";
    else if (!connection) reason = "account_unavailable";
    else {
      const c = cache?.has(connection.id)
        ? cache.get(connection.id)
        : await options.connections.getCredentials(connection.id);
      cache?.set(connection.id, c);
      let granted = false,
        supported = false,
        window = true;
      if (
        event.provider === "instagram_comments" &&
        connection.provider === "instagram_comments" &&
        event.platform === "instagram" &&
        event.eventType === "comment"
      ) {
        supported = true;
        granted = hasActiveInstagramCommentsGrant(
          parseInstagramConnectionCredentials(c ?? {}),
          now(),
        );
      } else if (
        event.provider === "instagram_messages" &&
        connection.provider === "instagram_messages" &&
        event.platform === "instagram" &&
        event.eventType === "message"
      ) {
        supported = true;
        granted = hasActiveInstagramMessagesGrant(
          parseInstagramMessagesConnectionCredentials(c ?? {}),
          now(),
        );
        const w = instagramMessagesReplyWindow(event, now());
        window = Boolean(w && now() < w.expiresAtMs);
      } else if (
        (event.provider === "facebook_comments" ||
          event.provider === "facebook_messages") &&
        connection.provider === event.provider &&
        event.platform === "facebook" &&
        event.eventType ===
          (event.provider === "facebook_messages" ? "message" : "comment")
      ) {
        supported = true;
        const lane =
          event.provider === "facebook_messages" ? "messages" : "comments";
        granted = hasActiveFacebookEngagementGrant(
          parseFacebookEngagementConnectionCredentials(c ?? {}),
          lane,
          now(),
        );
        if (lane === "messages") {
          const w = facebookMessagesReplyWindow(event, now());
          window = Boolean(w && now() < w.expiresAtMs);
        }
      } else if (
        event.provider === "tiktok_comments" &&
        connection.provider === "tiktok_comments" &&
        event.platform === "tiktok" &&
        event.eventType === "comment"
      ) {
        supported = true;
        granted = hasActiveTikTokCommentsGrant(
          parseTikTokCommentsConnectionCredentials(c ?? {}),
          now(),
        );
      }
      reason = !supported
        ? "unsupported"
        : !granted
          ? "grant_required"
          : !window
            ? "window_closed"
            : "ready";
    }
    const publicEvent: MusaInboxEvent = {
      id: event.id,
      provider: safe(event.provider, 80),
      platform: safe(event.platform, 40),
      kind: event.eventType,
      author: safe(event.authorName, 160, "Guest"),
      text: safe(event.text, 8000),
      receivedAt: event.receivedAt,
      status: event.status,
      connectionLabel: safe(
        connection?.brandLabel || connection?.handle,
        160,
        "Account unavailable",
      ),
      canReply: reason === "ready",
      reason,
      repliedText:
        event.repliedText == null ? null : safe(event.repliedText, 1000),
      repliedAt: event.repliedAt ?? null,
    };
    const snapshot = {
      event: publicEvent,
      target: {
        externalId: event.externalId,
        parentExternalId: event.parentExternalId ?? null,
        pageId: event.pageId ?? null,
        authorId: event.authorId ?? null,
        providerOccurredAt: event.providerOccurredAt ?? null,
        connectionId: event.connectionId ?? null,
      },
      connection: connection
        ? {
            id: connection.id,
            provider: connection.provider,
            version: connection.updatedAt,
          }
        : null,
    };
    return { publicEvent, snapshot };
  }
  async function get(key: string, id: unknown) {
    if (typeof id !== "string" || !UUID.test(id)) return fail("request");
    const e = await options.events.get(id, key);
    if (!e) return fail("unavailable");
    return inspect(key, e);
  }
  return async function action(
    key: string,
    b: Record<string, unknown>,
    dispatch: (
      path: string,
      text: string,
      requestKey: string,
    ) => Promise<Response>,
  ): Promise<Record<string, unknown>> {
    if (!options.enabled) return fail("off");
    const fields: Record<string, string[]> = {
      accounts: [],
      list: [],
      get: ["id"],
      review: ["id", "text"],
      reply: ["id", "text", "digest", "expiresAt", "confirmed"],
    };
    if (
      typeof b.action !== "string" ||
      !Object.hasOwn(fields, b.action) ||
      Object.keys(b).some(
        (k) => !["action", ...fields[String(b.action)]].includes(k),
      )
    )
      return fail("request");
    if (b.action === "accounts") {
      const owned = await options.connections.list(key);
      if (owned.length > 200) return fail("unavailable");
      return {
        ok: true,
        contract: "musa-inbox-v1",
        providers: MUSA_INBOX_PROVIDERS.map((id) => {
          const p = options.registry?.get(id);
          return {
            id,
            available: Boolean(p?.descriptor.configured && supportsOAuth(p)),
          };
        }),
        accounts: owned
          .filter((c) =>
            (MUSA_INBOX_PROVIDERS as readonly string[]).includes(c.provider),
          )
          .map((c) => ({
            id: c.id,
            provider: c.provider,
            label: safe(c.brandLabel || c.handle, 160),
            status: c.status,
          })),
      };
    }
    await options.events.checkReadiness();
    if (b.action === "list") {
      const rows = await options.events.list(key, { limit: 50 });
      if (rows.length > 50) return fail("unavailable");
      const owned = await options.connections.list(key),
        cache = new Map<string, Record<string, unknown> | undefined>();
      const events = [];
      for (const e of rows)
        events.push((await inspect(key, e, owned, cache)).publicEvent);
      return { ok: true, contract: "musa-inbox-v1", events, limit: 50 };
    }
    const current = await get(key, b.id);
    if (b.action === "get")
      return {
        ok: true,
        contract: "musa-inbox-v1",
        event: current.publicEvent,
      };
    const text = inboxReplyText(b.text);
    if (!current.publicEvent.canReply) return fail("changed");
    if (b.action === "review") {
      const expiresAt = new Date(now() + 5 * 60_000).toISOString();
      const review: MusaInboxReview = {
        event: current.publicEvent,
        text,
        expiresAt,
        digest: hash({ key, snapshot: current.snapshot, text, expiresAt }),
      };
      return { ok: true, contract: "musa-inbox-v1", review };
    }
    const expiry =
      typeof b.expiresAt === "string" ? Date.parse(b.expiresAt) : NaN;
    if (
      b.confirmed !== true ||
      !Number.isFinite(expiry) ||
      expiry <= now() ||
      expiry > now() + 5 * 60_000 ||
      b.digest !==
        hash({ key, snapshot: current.snapshot, text, expiresAt: b.expiresAt })
    )
      return fail("changed");
    // Native provider handlers own the durable event/action reservation, grant
    // fences, message windows and ambiguous-result lock. Never replace that path.
    let response: Response;
    try {
      response = await dispatch(
        `/v1/inbox/${current.publicEvent.id}/reply`,
        text,
        `musa-inbox-v1:${String(b.digest)}`,
      );
    } catch {
      return {
        ok: true,
        contract: "musa-inbox-v1",
        receipt: { state: "unknown", event: current.publicEvent },
      };
    }
    await response.body?.cancel();
    let after: MusaInboxEvent;
    try {
      after = (await get(key, b.id)).publicEvent;
    } catch {
      return {
        ok: true,
        contract: "musa-inbox-v1",
        receipt: { state: "unknown", event: current.publicEvent },
      };
    }
    const state =
      response.ok && after.status === "replied" && after.repliedText === text
        ? "confirmed"
        : after.status === "new" &&
            response.status >= 400 &&
            response.status < 500
          ? "refused"
          : "unknown";
    return {
      ok: true,
      contract: "musa-inbox-v1",
      receipt: { state, event: after },
    };
  };
}
