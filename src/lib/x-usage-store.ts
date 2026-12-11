export const X_TEXT_MONTHLY_LIMIT = 100;
export const X_LINK_PACK_CREDITS = 40;
export const X_LINK_PACK_PRICE_CENTS = 1_000;
export const X_LINK_PACK_CURRENCY = "usd";
export const X_LINK_PACK_PRODUCT = "social_fanout_x_link_pack";

export type XUsageKind = "text" | "link";

export type XUsageSnapshot = {
  periodStart: string;
  nextResetAt: string;
  textPublishesUsed: number;
  textPublishesLimit: number;
  textPublishesRemaining: number;
  linkCreditsAvailable: number;
};

export type XUsageCheckResult =
  | {
      ok: true;
      kind: XUsageKind;
      snapshot: XUsageSnapshot;
    }
  | {
      ok: false;
      status: 402;
      code: "x_link_credits_required" | "x_text_limit_exceeded";
      message: string;
      kind: XUsageKind;
      snapshot: XUsageSnapshot;
    };

export type XUsageReservationResult = XUsageCheckResult & {
  reservationId?: string;
};

export type XLinkPackGrantInput = {
  apiKeyId: string;
  checkoutSessionId: string;
  stripeEventId: string;
  credits: number;
};

export type XLinkPackGrantResult = {
  granted: boolean;
  creditsGranted: number;
  snapshot: XUsageSnapshot;
};

export type XUsageStore = {
  checkReadiness(): Promise<void>;
  snapshot(apiKeyId: string): Promise<XUsageSnapshot>;
  check(apiKeyId: string, text: string): Promise<XUsageCheckResult>;
  reserve(input: {
    apiKeyId: string;
    reservationId: string;
    text: string;
  }): Promise<XUsageReservationResult>;
  commit(reservationId: string): Promise<void>;
  release(reservationId: string): Promise<void>;
  grantLinkPack(input: XLinkPackGrantInput): Promise<XLinkPackGrantResult>;
};

type MemoryReservation = {
  apiKeyId: string;
  kind: XUsageKind;
  periodStart: string;
  status: "reserved" | "consumed" | "released";
};

export function createMemoryXUsageStore(
  now: () => Date = () => new Date(),
): XUsageStore {
  const linkCredits = new Map<string, number>();
  const textUsage = new Map<string, number>();
  const reservations = new Map<string, MemoryReservation>();
  const grants = new Set<string>();

  function snapshot(apiKeyId: string): XUsageSnapshot {
    const periodStart = utcPeriodStart(now());
    const used = textUsage.get(`${apiKeyId}:${periodStart}`) ?? 0;
    return makeSnapshot(
      periodStart,
      used,
      linkCredits.get(apiKeyId) ?? 0,
    );
  }

  function reserveExisting(
    reservationId: string,
    apiKeyId: string,
    kind: XUsageKind,
  ): XUsageReservationResult | undefined {
    const existing = reservations.get(reservationId);
    if (!existing) return undefined;
    if (existing.apiKeyId !== apiKeyId || existing.kind !== kind) {
      throw new Error(
        `X usage reservation ${reservationId} was reused with different input.`,
      );
    }
    if (existing.status === "reserved" || existing.status === "consumed") {
      return {
        ok: true,
        kind,
        reservationId,
        snapshot: snapshot(apiKeyId),
      };
    }
    return undefined;
  }

  return {
    async checkReadiness() {},

    async snapshot(apiKeyId) {
      return snapshot(apiKeyId);
    },

    async check(apiKeyId, text) {
      return evaluateAllowance(snapshot(apiKeyId), xUsageKind(text));
    },

    async reserve({ apiKeyId, reservationId, text }) {
      const kind = xUsageKind(text);
      const existing = reserveExisting(reservationId, apiKeyId, kind);
      if (existing) return existing;

      const allowance = evaluateAllowance(snapshot(apiKeyId), kind);
      if (!allowance.ok) return allowance;
      const periodStart = allowance.snapshot.periodStart;
      if (kind === "link") {
        linkCredits.set(
          apiKeyId,
          allowance.snapshot.linkCreditsAvailable - 1,
        );
      } else {
        const key = `${apiKeyId}:${periodStart}`;
        textUsage.set(key, allowance.snapshot.textPublishesUsed + 1);
      }
      reservations.set(reservationId, {
        apiKeyId,
        kind,
        periodStart,
        status: "reserved",
      });
      return {
        ok: true,
        kind,
        reservationId,
        snapshot: snapshot(apiKeyId),
      };
    },

    async commit(reservationId) {
      const reservation = reservations.get(reservationId);
      if (!reservation || reservation.status !== "reserved") return;
      reservation.status = "consumed";
    },

    async release(reservationId) {
      const reservation = reservations.get(reservationId);
      if (!reservation || reservation.status !== "reserved") return;
      if (reservation.kind === "link") {
        linkCredits.set(
          reservation.apiKeyId,
          (linkCredits.get(reservation.apiKeyId) ?? 0) + 1,
        );
      } else {
        const key = `${reservation.apiKeyId}:${reservation.periodStart}`;
        textUsage.set(key, Math.max(0, (textUsage.get(key) ?? 0) - 1));
      }
      reservation.status = "released";
    },

    async grantLinkPack(input) {
      const granted = !grants.has(input.checkoutSessionId);
      if (granted) {
        grants.add(input.checkoutSessionId);
        linkCredits.set(
          input.apiKeyId,
          (linkCredits.get(input.apiKeyId) ?? 0) + input.credits,
        );
      }
      return {
        granted,
        creditsGranted: granted ? input.credits : 0,
        snapshot: snapshot(input.apiKeyId),
      };
    },
  };
}

export function xPostContainsLink(text: string): boolean {
  return (
    /(?:https?:\/\/|www\.)[^\s]+/i.test(text) ||
    /(?:^|[\s(])(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[:/?#\s),.!?]|$)/i.test(text)
  );
}

export function xUsageKind(text: string): XUsageKind {
  return xPostContainsLink(text) ? "link" : "text";
}

export function makeSnapshot(
  periodStart: string,
  textPublishesUsed: number,
  linkCreditsAvailable: number,
): XUsageSnapshot {
  const start = new Date(`${periodStart}T00:00:00.000Z`);
  const nextResetAt = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1),
  ).toISOString();
  return {
    periodStart,
    nextResetAt,
    textPublishesUsed,
    textPublishesLimit: X_TEXT_MONTHLY_LIMIT,
    textPublishesRemaining: Math.max(
      0,
      X_TEXT_MONTHLY_LIMIT - textPublishesUsed,
    ),
    linkCreditsAvailable,
  };
}

export function utcPeriodStart(now: Date = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(
    2,
    "0",
  )}-01`;
}

function evaluateAllowance(
  snapshot: XUsageSnapshot,
  kind: XUsageKind,
): XUsageCheckResult {
  if (kind === "link" && snapshot.linkCreditsAvailable < 1) {
    return {
      ok: false,
      status: 402,
      code: "x_link_credits_required",
      message:
        `X charges a higher provider fee for posts with links. Buy an X Link Pack (${X_LINK_PACK_CREDITS} linked posts for $10) before publishing this post.`,
      kind,
      snapshot,
    };
  }
  if (
    kind === "text" &&
    snapshot.textPublishesUsed >= snapshot.textPublishesLimit
  ) {
    return {
      ok: false,
      status: 402,
      code: "x_text_limit_exceeded",
      message: `This key includes ${X_TEXT_MONTHLY_LIMIT} text-only X posts per UTC month. The allowance resets at ${snapshot.nextResetAt}.`,
      kind,
      snapshot,
    };
  }
  return { ok: true, kind, snapshot };
}
