import type { ConnectionsStore } from "./connections-store.js";
import {
  CONNECTION_LIFECYCLES,
  assessConnectionGrant,
  clearProviderLoginRejection,
  grantNeedsReconnect,
  markExpiredGrantReconnectRequired,
  recordProviderLoginRejection,
  type GrantAssessment,
  type GrantStatus,
} from "./connection-lifecycle.js";
import type {
  ConnectionMaintainer,
  LaneRenewalResult,
} from "./connection-maintainers.js";

export type ReconnectCandidate = {
  connectionId: string;
  apiKeyId: string;
  provider: string;
  credentials: Record<string, unknown>;
  assessment: GrantAssessment;
};

export type ReconnectNotifier = {
  /**
   * Notify owners about lanes that need them — broken now, or working but
   * facing a deadline no renewal can move — and return the emails sent.
   */
  notify(candidates: readonly ReconnectCandidate[], now: number): Promise<number>;
};

export type ConnectionMaintenanceOptions = {
  connectionsStore: ConnectionsStore;
  maintainers: readonly ConnectionMaintainer[];
  notifier?: ReconnectNotifier;
  now?: () => number;
  intervalMs?: number;
  log?: (line: string) => void;
  /** True once shutdown starts; the pass stops starting new provider work. */
  shouldStop?: () => boolean;
};

export type LaneMaintenanceSummary = LaneRenewalResult & {
  rejected: number;
  markedReconnect: number;
  /** Working logins the owner must renew by signing in before they expire. */
  reconnectSoon: number;
  statuses: Partial<Record<GrantStatus, number>>;
};

export type ConnectionMaintenanceSummary = {
  lanes: Record<string, LaneMaintenanceSummary>;
  needsReconnect: number;
  reconnectSoon: number;
  notified: number;
};

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * One pass over every connection lane: renew what is due (including the
 * weekly refresh-token keepalive), check that the provider still accepts each
 * Meta-family login, persist reconnect_required on grants that can no longer
 * be renewed, and tell owners what needs them now or before a hard deadline.
 */
export async function runConnectionMaintenance(
  options: ConnectionMaintenanceOptions,
): Promise<ConnectionMaintenanceSummary> {
  const store = options.connectionsStore;
  const now = (options.now ?? Date.now)();
  const lanes: Record<string, LaneMaintenanceSummary> = {};
  const lane = (provider: string) =>
    (lanes[provider] ??= {
      maintained: 0,
      failed: 0,
      reconnectRequired: 0,
      rejected: 0,
      markedReconnect: 0,
      reconnectSoon: 0,
      statuses: {},
    });
  const maintainers = new Map(
    options.maintainers.map((maintainer) => [maintainer.provider, maintainer]),
  );

  const stopped = () => Boolean(options.shouldStop?.());
  for (const maintainer of options.maintainers) {
    if (stopped()) break;
    try {
      Object.assign(lane(maintainer.provider), await maintainer.renew(now, options.shouldStop));
    } catch {
      lane(maintainer.provider).failed += 1;
    }
  }

  const candidates: ReconnectCandidate[] = [];
  let needsReconnect = 0;
  let reconnectSoon = 0;
  if (store.listByProvider) {
    for (const [provider, spec] of Object.entries(CONNECTION_LIFECYCLES)) {
      if (stopped()) break;
      if (spec.kind === "never-expires") continue;
      const summary = lane(provider);
      let rows: Awaited<ReturnType<NonNullable<ConnectionsStore["listByProvider"]>>>;
      try {
        rows = await store.listByProvider(provider);
      } catch {
        summary.failed += 1;
        continue;
      }
      const checkLogin = maintainers.get(provider)?.checkLogin;
      for (const row of rows) {
        if (stopped()) break;
        let credentials = row.credentials;
        let assessment = assessConnectionGrant(provider, credentials, now);
        if (
          checkLogin &&
          (!grantNeedsReconnect(assessment) ||
            assessment.reason === "provider_rejected_login")
        ) {
          const check = await checkLogin(row).catch(() => "unknown" as const);
          if (check === "rejected") {
            // Pinned to the snapshot that was checked: a token renewed since
            // then is never marked by this result.
            if (await recordProviderLoginRejection(store, row.id, provider, row.credentials, now).catch(() => false)) {
              summary.rejected += 1;
            }
          } else if (check === "accepted" && assessment.reason === "provider_rejected_login") {
            await clearProviderLoginRejection(store, row.id, provider, row.credentials).catch(() => undefined);
          }
          if (check !== "unknown") {
            credentials = (await store.getCredentials(row.id).catch(() => undefined)) ?? credentials;
            assessment = assessConnectionGrant(provider, credentials, now);
          }
        }
        if (
          assessment.status === "expired" &&
          (await markExpiredGrantReconnectRequired(store, { id: row.id, credentials }, provider).catch(() => false))
        ) {
          summary.markedReconnect += 1;
        }
        summary.statuses[assessment.status] = (summary.statuses[assessment.status] ?? 0) + 1;
        const broken = grantNeedsReconnect(assessment);
        const expiring = assessment.reason === "reconnect_before_expiry";
        if (broken) needsReconnect += 1;
        if (expiring) {
          reconnectSoon += 1;
          summary.reconnectSoon += 1;
        }
        if (broken || expiring) {
          candidates.push({
            connectionId: row.id,
            apiKeyId: row.apiKeyId,
            provider,
            credentials,
            assessment,
          });
        }
      }
    }
  }

  let notified = 0;
  if (options.notifier && candidates.length > 0 && !stopped()) {
    notified = await options.notifier.notify(candidates, now).catch(() => 0);
  }
  return { lanes, needsReconnect, reconnectSoon, notified };
}

/** Notify the owner right away when one connection's login was just rejected. */
export async function notifyConnectionNow(
  options: Pick<ConnectionMaintenanceOptions, "connectionsStore" | "notifier" | "now">,
  provider: string,
  connectionId: string,
): Promise<void> {
  if (!options.notifier || !options.connectionsStore.listByProvider) return;
  const now = (options.now ?? Date.now)();
  const row = (await options.connectionsStore.listByProvider(provider)).find(
    (candidate) => candidate.id === connectionId,
  );
  if (!row) return;
  const assessment = assessConnectionGrant(provider, row.credentials, now);
  if (!grantNeedsReconnect(assessment)) return;
  await options.notifier.notify(
    [{ connectionId, apiKeyId: row.apiKeyId, provider, credentials: row.credentials, assessment }],
    now,
  );
}

export function formatMaintenanceSummary(
  summary: ConnectionMaintenanceSummary,
): string | undefined {
  const parts = Object.entries(summary.lanes)
    .map(([provider, lane]) => {
      const fields = [
        lane.maintained ? `renewed=${lane.maintained}` : "",
        lane.failed ? `renewal_failed=${lane.failed}` : "",
        lane.rejected ? `login_rejected=${lane.rejected}` : "",
        lane.markedReconnect ? `marked_reconnect=${lane.markedReconnect}` : "",
        lane.reconnectSoon ? `reconnect_soon=${lane.reconnectSoon}` : "",
        lane.statuses.expired ? `expired=${lane.statuses.expired}` : "",
        lane.statuses.reconnect_required
          ? `reconnect_required=${lane.statuses.reconnect_required}`
          : "",
      ].filter(Boolean);
      return fields.length ? `${provider} ${fields.join(" ")}` : "";
    })
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  return `[connection-maintenance] needs_reconnect=${summary.needsReconnect} notified=${summary.notified} reconnect_soon=${summary.reconnectSoon} | ${parts.join(" | ")}`;
}

export function startConnectionMaintenance(
  options: ConnectionMaintenanceOptions,
): () => void {
  const log = options.log ?? ((line: string) => console.warn(line));
  let running = false;
  let stopped = false;
  const shouldStop = () => stopped || Boolean(options.shouldStop?.());
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const line = formatMaintenanceSummary(
        await runConnectionMaintenance({ ...options, shouldStop }),
      );
      if (line) log(line);
    } catch {
      log("[connection-maintenance] tick failed");
    } finally {
      running = false;
    }
  };
  const handle = setInterval(tick, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  handle.unref?.();
  void tick();
  return () => {
    stopped = true;
    clearInterval(handle);
  };
}
