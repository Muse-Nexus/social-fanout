import {
  makeSnapshot,
  X_LINK_PACK_CREDITS,
  type XLinkPackGrantResult,
  type XUsageCheckResult,
  type XUsageReservationResult,
  type XUsageStore,
  xUsageKind,
} from "./x-usage-store.js";

export type SupabaseXUsageStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

type SnapshotRow = {
  period_start: string;
  text_publishes_used: number;
  link_credits_available: number;
};

type ReservationRow = SnapshotRow & {
  allowed: boolean;
  kind: "text" | "link";
  code: string | null;
};

type GrantRow = SnapshotRow & {
  granted: boolean;
  credits_granted: number;
};

export function createSupabaseXUsageStore(
  options: SupabaseXUsageStoreOptions,
): XUsageStore {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function rpc<T>(
    name: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const response = await fetchImpl(`${baseUrl}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: {
        apikey: options.serviceRoleKey,
        Authorization: `Bearer ${options.serviceRoleKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Supabase RPC ${name} failed (${response.status})${detail ? `: ${detail}` : ""}`,
      );
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  async function snapshot(apiKeyId: string) {
    const rows = await rpc<SnapshotRow[]>("social_fanout_x_usage_snapshot", {
      p_api_key_id: apiKeyId,
    });
    const row = rows[0];
    if (!row) throw new Error("X usage snapshot returned no row.");
    return makeSnapshot(
      row.period_start,
      Number(row.text_publishes_used),
      Number(row.link_credits_available),
    );
  }

  return {
    async checkReadiness() {
      await rpc("social_fanout_x_usage_snapshot", {
        p_api_key_id: "__healthcheck__",
      });
    },

    snapshot,

    async check(apiKeyId, text): Promise<XUsageCheckResult> {
      const kind = xUsageKind(text);
      const current = await snapshot(apiKeyId);
      if (kind === "link" && current.linkCreditsAvailable < 1) {
        return {
          ok: false,
          status: 402,
          code: "x_link_credits_required",
          message:
            `X charges a higher provider fee for posts with links. Buy an X Link Pack (${X_LINK_PACK_CREDITS} linked posts for $10) before publishing this post.`,
          kind,
          snapshot: current,
        };
      }
      if (
        kind === "text" &&
        current.textPublishesUsed >= current.textPublishesLimit
      ) {
        return {
          ok: false,
          status: 402,
          code: "x_text_limit_exceeded",
          message: `This key includes ${current.textPublishesLimit} text-only X posts per UTC month. The allowance resets at ${current.nextResetAt}.`,
          kind,
          snapshot: current,
        };
      }
      return { ok: true, kind, snapshot: current };
    },

    async reserve(input): Promise<XUsageReservationResult> {
      const rows = await rpc<ReservationRow[]>(
        "reserve_social_fanout_x_usage",
        {
          p_api_key_id: input.apiKeyId,
          p_reservation_id: input.reservationId,
          p_kind: xUsageKind(input.text),
        },
      );
      const row = rows[0];
      if (!row) throw new Error("X usage reservation returned no row.");
      const current = makeSnapshot(
        row.period_start,
        Number(row.text_publishes_used),
        Number(row.link_credits_available),
      );
      if (!row.allowed) {
        const code =
          row.code === "x_text_limit_exceeded"
            ? "x_text_limit_exceeded"
            : "x_link_credits_required";
        return {
          ok: false,
          status: 402,
          code,
          message:
            code === "x_text_limit_exceeded"
              ? `This key includes ${current.textPublishesLimit} text-only X posts per UTC month. The allowance resets at ${current.nextResetAt}.`
              : `X charges a higher provider fee for posts with links. Buy an X Link Pack (${X_LINK_PACK_CREDITS} linked posts for $10) before publishing this post.`,
          kind: row.kind,
          snapshot: current,
        };
      }
      return {
        ok: true,
        kind: row.kind,
        reservationId: input.reservationId,
        snapshot: current,
      };
    },

    async commit(reservationId) {
      await rpc("finalize_social_fanout_x_usage", {
        p_reservation_id: reservationId,
        p_status: "consumed",
      });
    },

    async release(reservationId) {
      await rpc("finalize_social_fanout_x_usage", {
        p_reservation_id: reservationId,
        p_status: "released",
      });
    },

    async grantLinkPack(input): Promise<XLinkPackGrantResult> {
      const rows = await rpc<GrantRow[]>("grant_social_fanout_x_link_pack", {
        p_api_key_id: input.apiKeyId,
        p_checkout_session_id: input.checkoutSessionId,
        p_stripe_event_id: input.stripeEventId,
        p_credits: input.credits,
      });
      const row = rows[0];
      if (!row) throw new Error("X Link Pack grant returned no row.");
      return {
        granted: row.granted,
        creditsGranted: Number(row.credits_granted),
        snapshot: makeSnapshot(
          row.period_start,
          Number(row.text_publishes_used),
          Number(row.link_credits_available),
        ),
      };
    },
  };
}
