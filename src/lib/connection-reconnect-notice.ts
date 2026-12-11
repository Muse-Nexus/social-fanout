import type { ApiKeyStore } from "./api-key-store.js";
import type { ConnectionsStore } from "./connections-store.js";
import {
  currentGrantToken,
  grantTokenFingerprint,
  type GrantAssessment,
  type GrantReason,
} from "./connection-lifecycle.js";
import type {
  ReconnectCandidate,
  ReconnectNotifier,
} from "./connection-maintenance.js";
import type { Mailer } from "./mailer.js";
import type { UserDirectory } from "./trial-ending-email.js";

export const RECONNECT_NOTICE_FIELD = "reconnectNotice";

export type ReconnectNotifierOptions = {
  connectionsStore: ConnectionsStore;
  apiKeyStore: Pick<ApiKeyStore, "list" | "listFingerprints">;
  resolveUser: UserDirectory;
  mailer: Mailer;
  dashboardUrl: string;
  providerName: (provider: string) => string;
};

/**
 * Email the account owner once per broken login, and once ahead of a deadline
 * no renewal can move (a periodic reconnect, a refresh token with a fixed
 * life). Notices are keyed to the token, so a reconnect or renewal re-arms
 * them, and a login warned about early is still reported when it expires.
 * Only connections on a signed-in owner's active keys are reported; orphaned
 * rows on revoked keys stay quiet.
 */
export function createReconnectNotifier(
  options: ReconnectNotifierOptions,
): ReconnectNotifier {
  return {
    async notify(candidates, now) {
      if (!options.mailer.isConfigured() || candidates.length === 0) return 0;
      const unsent = candidates.filter(
        (candidate) => readNoticeKey(candidate.credentials) !== noticeKey(candidate),
      );
      if (unsent.length === 0) return 0;

      const ownerByFingerprint = await ownersByFingerprint(options.apiKeyStore);
      const byOwner = new Map<string, ReconnectCandidate[]>();
      for (const candidate of unsent) {
        const owner = ownerByFingerprint.get(candidate.apiKeyId);
        if (!owner) continue;
        byOwner.set(owner, [...(byOwner.get(owner) ?? []), candidate]);
      }

      let sent = 0;
      for (const [owner, items] of byOwner) {
        const recipient = await options.resolveUser(owner).catch(() => undefined);
        if (!recipient?.email || !recipient.emailConfirmed) continue;
        const handles = await connectionHandles(options.connectionsStore, items);
        const broken = items.filter((item) => !isAdvanceNotice(item));
        const expiring = items.filter(isAdvanceNotice);
        for (const [group, copy] of [
          [broken, BROKEN_NOTICE],
          [expiring, ADVANCE_NOTICE],
        ] as const) {
          if (group.length === 0) continue;
          const lines = group.map((item) => {
            const name = options.providerName(item.provider);
            const handle = handles.get(item.connectionId);
            return {
              label: handle ? `${name} (${handle})` : name,
              reason: copy.reason(name, item.assessment),
            };
          });
          const subject =
            lines.length === 1
              ? `${copy.subject}: ${lines[0]!.label} on Social Fanout`
              : `${copy.subject}: ${lines.length} Social Fanout connections`;
          try {
            await options.mailer.send({
              to: recipient.email,
              subject,
              text: noticeText(copy, lines, options.dashboardUrl),
              html: noticeHtml(copy, lines, options.dashboardUrl),
              // RFC 3834: a system notice, so autoresponders (including our own
              // support inbox) must not answer it.
              headers: { "Auto-Submitted": "auto-generated" },
            });
          } catch {
            continue;
          }
          sent += 1;
          for (const item of group) {
            await options.connectionsStore
              .updateCredentials?.(item.connectionId, {
                [RECONNECT_NOTICE_FIELD]: { key: noticeKey(item), at: now },
              })
              .catch(() => undefined);
          }
        }
      }
      return sent;
    },
  };
}

/** Working now, but its owner must sign in again before a fixed deadline. */
function isAdvanceNotice(candidate: ReconnectCandidate): boolean {
  return candidate.assessment.reason === "reconnect_before_expiry";
}

/**
 * One notice per broken login: keyed to the token alone, so the same login
 * moving from "expired" to "reconnect_required" between passes never sends a
 * second email, while a renewed or reconnected token re-arms it. The early
 * warning has its own key, so it never silences the notice at expiry.
 */
function noticeKey(candidate: ReconnectCandidate): string {
  const token = currentGrantToken(candidate.provider, candidate.credentials);
  const key = token ? grantTokenFingerprint(token) : "no-token";
  return isAdvanceNotice(candidate) ? `advance:${key}` : key;
}

function readNoticeKey(credentials: Record<string, unknown>): string | undefined {
  const notice = credentials[RECONNECT_NOTICE_FIELD];
  return typeof notice === "object" && notice !== null &&
    typeof (notice as { key?: unknown }).key === "string"
    ? (notice as { key: string }).key
    : undefined;
}

async function ownersByFingerprint(
  apiKeyStore: ReconnectNotifierOptions["apiKeyStore"],
): Promise<Map<string, string>> {
  const owners = new Set(
    (await apiKeyStore.list())
      .map((key) => key.userId)
      .filter((id): id is string => Boolean(id)),
  );
  const byFingerprint = new Map<string, string>();
  for (const owner of owners) {
    for (const fingerprint of await apiKeyStore.listFingerprints(owner)) {
      byFingerprint.set(fingerprint, owner);
    }
  }
  return byFingerprint;
}

async function connectionHandles(
  store: ConnectionsStore,
  items: readonly ReconnectCandidate[],
): Promise<Map<string, string>> {
  const handles = new Map<string, string>();
  for (const apiKeyId of new Set(items.map((item) => item.apiKeyId))) {
    const connections = await store.list(apiKeyId).catch(() => []);
    for (const connection of connections) handles.set(connection.id, connection.handle);
  }
  return handles;
}

function reasonText(name: string, reason: GrantReason | undefined): string {
  switch (reason) {
    case "provider_rejected_login":
      return `${name} stopped accepting this login. It was revoked or expired on ${name}'s side, for example after a password change or security check.`;
    case "refresh_access_expired":
      return "Its renewal access expired.";
    case "token_missing":
      return "Its saved login is incomplete.";
    case "grant_reconnect_required":
      return "Its login could not be renewed.";
    default:
      return "Its login expired.";
  }
}

function expiryText(assessment: GrantAssessment): string {
  if (assessment.expiresAt === undefined) return "Its login expires within a week.";
  const date = new Date(assessment.expiresAt).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  return `Its login expires on ${date} (UTC) and can't renew itself.`;
}

type NoticeCopy = {
  subject: string;
  intro: { one: string; many: string };
  outcome: string;
  reason: (name: string, assessment: GrantAssessment) => string;
};

const BROKEN_NOTICE: NoticeCopy = {
  subject: "Reconnect needed",
  intro: {
    one: "One of your Social Fanout connections needs you to sign in again:",
    many: "These Social Fanout connections need you to sign in again:",
  },
  outcome: "Posts, comments and messages for these connections are paused until you reconnect.",
  reason: (name, assessment) => reasonText(name, assessment.reason),
};

const ADVANCE_NOTICE: NoticeCopy = {
  subject: "Reconnect soon",
  intro: {
    one: "One of your Social Fanout connections needs you to sign in again soon:",
    many: "These Social Fanout connections need you to sign in again soon:",
  },
  outcome: "Everything still works today. Sign in again before then so posts keep going out.",
  reason: (_name, assessment) => expiryText(assessment),
};

type NoticeLine = { label: string; reason: string };

function noticeText(
  copy: NoticeCopy,
  lines: readonly NoticeLine[],
  dashboardUrl: string,
): string {
  return [
    lines.length === 1 ? copy.intro.one : copy.intro.many,
    "",
    ...lines.map((line) => `- ${line.label}: ${line.reason}`),
    "",
    copy.outcome,
    `Reconnect from your dashboard: ${dashboardUrl}`,
  ].join("\n");
}

function noticeHtml(
  copy: NoticeCopy,
  lines: readonly NoticeLine[],
  dashboardUrl: string,
): string {
  const items = lines
    .map((line) => `<li><strong>${escapeHtml(line.label)}</strong>: ${escapeHtml(line.reason)}</li>`)
    .join("");
  return [
    `<p>${escapeHtml(lines.length === 1 ? copy.intro.one : copy.intro.many)}</p>`,
    `<ul>${items}</ul>`,
    `<p>${escapeHtml(copy.outcome)}</p>`,
    `<p><a href="${escapeHtml(dashboardUrl)}">Reconnect from your dashboard</a></p>`,
  ].join("");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
