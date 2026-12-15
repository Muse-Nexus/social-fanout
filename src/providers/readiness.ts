import type { ProviderId } from "../adapters/types.js";
import type { ProviderDescriptor } from "./types.js";
import { lifecycleForProvider } from "../lib/connection-lifecycle.js";

/**
 * Operational readiness of a provider, separate from `configured`.
 *
 * - "production"   — Provider app has full live access; its documented action
 *                    works for an eligible connected user.
 * - "limited"      — Provider app is held behind an upstream or named
 *                    production-verification gate (e.g. YouTube pending its
 *                    Google/YouTube reviews).
 * - "sandbox"      — Provider app is in sandbox/app-review mode; publishes are
 *                    gated to test accounts only (e.g. TikTok pre-approval).
 * - "unconfigured" — Provider credentials/env are missing.
 *
 * This is surfaced through `/v1/providers` and rendered in the dashboard so
 * users understand which connections will fail in production before they try
 * to publish.
 */
export type ProviderReadinessStatus =
  | "production"
  | "limited"
  | "sandbox"
  | "unconfigured";

export type ProviderReadiness = {
  status: ProviderReadinessStatus;
  label: string;
  note?: string;
  /**
   * Structured explanation for a non-production readiness state. Consumers
   * should use this instead of turning every restriction into a generic
   * "unavailable" message.
   */
  blocker?: ProviderReadinessBlocker;
  /**
   * Whether a configured provider is available with its documented credential
   * lifecycle. Requires production readiness and an explicitly supported
   * lifecycle: automatic refresh, a non-expiring credential, or periodic
   * reconnect with expiry warnings and actionable reconnect errors.
   * This does not certify the health of any individual connection.
   */
  sellableToday: boolean;
};

export type ProviderReadinessBlockerOwner =
  | "provider"
  | "socialfanout"
  | "account"
  | "deployment"
  | "mixed"
  | "unknown";

export type ProviderReadinessBlocker = {
  owner: ProviderReadinessBlockerOwner;
  label: string;
  nextStep: string;
};

/**
 * How a provider's action credential behaves over time. Only explicitly
 * supported lifecycles qualify for `sellableToday`; unknown providers remain
 * non-sellable even when configured and marked "production".
 *
 * Grounded in the actual code (not guessed):
 * - "auto-refresh"  — provider calls into credential-refresh.ts on publish and
 *                     persists rotated tokens. Verified: twitter, youtube,
 *                     reddit, pinterest, tiktok all import
 *                     `mergeRefreshedCredentials` / `accessTokenIsFresh` and
 *                     refresh inline before publishing.
 * - "never-expires" — credential is a long-lived API key, app password, or
 *                     channel webhook with no OAuth expiry. Verified: bluesky
 *                     (app password), discord (incoming webhook), resend/email
 *                     (API key).
 * - "periodic-reconnect" — LinkedIn member publishing has expiry warnings,
 *                     a reconnect action, and actionable expired-token errors.
 *                     Members reconnect when their grant lacks refresh access;
 *                     this classification does not promise automatic renewal.
 * - "expires-no-refresh" — no supported renewal/reconnect lifecycle declared;
 *                     conservative fallback for unknown providers.
 */
export type ProviderTokenLifecycle =
  | "auto-refresh"
  | "never-expires"
  | "periodic-reconnect"
  | "expires-no-refresh";

/**
 * Token lifecycle per provider id, derived from the one lifecycle table in
 * connection-lifecycle.ts so readiness, health, renewal and the dashboard can
 * never disagree. Sliding-window, refresh-token and page-token lanes all renew
 * without the user (the maintenance worker covers the sliding-window ones even
 * when idle). Providers absent from the table default to "expires-no-refresh"
 * (the conservative / not-sellable assumption) so a newly added OAuth provider
 * is never silently overclaimed as sellable.
 */
function tokenLifecycleFor(id: ProviderId): ProviderTokenLifecycle {
  const kind = lifecycleForProvider(id)?.kind;
  switch (kind) {
    case "sliding-window":
    case "refresh-token":
    case "page-token":
      return "auto-refresh";
    case "never-expires":
      return "never-expires";
    case "periodic-reconnect":
      return "periodic-reconnect";
    default:
      return "expires-no-refresh";
  }
}

/**
 * Compute `sellableToday` from a descriptor + resolved status.
 * Conservative by construction: unknown providers default to not-sellable.
 *
 * A provider is sellable today only when it is configured, its readiness is a
 * "production", and its credential lifecycle is explicitly supported. Approval
 * overrides still gate availability; a member reconnect requirement is a
 * connection-maintenance action, separate from the Pages approval gate.
 */
export function computeSellableToday(
  descriptor: ProviderDescriptor,
  status: ProviderReadinessStatus,
): boolean {
  if (!descriptor.configured) return false;
  if (status !== "production") return false;
  const lifecycle = tokenLifecycleFor(descriptor.id);
  return (
    lifecycle === "auto-refresh" ||
    lifecycle === "never-expires" ||
    lifecycle === "periodic-reconnect"
  );
}

const READINESS_LABEL: Record<ProviderReadinessStatus, string> = {
  production: "Production",
  limited: "Limited",
  sandbox: "Sandbox / app review",
  unconfigured: "Not configured",
};

/**
 * Default operational readiness per provider when no env override is set and
 * the provider is configured. Providers absent from this map default to
 * "production" once configured.
 */
const DEFAULT_READINESS: Partial<Record<ProviderId, ProviderReadinessStatus>> =
  {
    // Facebook Page publishing permissions are approved. Standalone Instagram
    // Publishing is independently approved and remains isolated in its own
    // provider/app; other review steps do not inherit these app approvals.
    meta: "production",
    // Meta approved and Published both dedicated Page engagement apps on
    // 2026-09-06. Separate eligible-Page grants, webhook subscriptions, and
    // native receive/reply canaries passed in production on 2026-09-07.
    facebook_comments: "production",
    facebook_messages: "production",
    instagram: "production",
    // Independent app approvals, active dedicated grants/subscriptions, native
    // receive/action evidence, and deployed OAuth app-ID mappings verified
    // on 2026-09-08. Each Professional account still authorizes each lane.
    instagram_comments: "production",
    instagram_messages: "production",
    threads: "production",
    // Standard access became active on 2026-08-31. A public native Pin on a
    // production Board passed publish, metadata read-back and signed-out
    // checks on 2026-11-01. Pinterest's Sandbox Board leak is still open, so
    // confirmed Sandbox Board ids stay blocked (PINTEREST_SANDBOX_BOARD_IDS).
    pinterest: "production",
    // TikTok Comments is a separate review lane. Keep configured review
    // credentials non-sellable until its provider approvals, eligible account
    // grant and native comment/reply verification are complete.
    tiktok_comments: "sandbox",
    youtube: "limited",
    // Member publishing is available with documented periodic reconnect.
    // Page publishing works for administered Pages under Development Tier;
    // Standard Tier remains pending for unrestricted customer Page access.
    linkedin: "production",
    "linkedin-pages": "limited",
    tiktok: "limited",
  };

const DEFAULT_NOTES: Partial<Record<ProviderId, string>> = {
  meta:
    "Facebook Page publishing permissions are approved. Standalone Instagram Publishing is independently approved in its own app and provider; Page-linked Instagram credentials are only a compatibility bridge.",
  facebook_comments:
    "Facebook Comments is available to eligible Page admins after separate authorization for each Page. Replies require an explicit request; Social Fanout does not auto-reply, and dashboard replies require a human click.",
  facebook_messages:
    "Facebook Messenger is available to eligible Page admins after separate authorization for each Page. Replies must be customer-initiated, text-only, and inside the standard 24-hour window. Cold outreach, automation, media replies, and Human Agent are not offered.",
  instagram:
    "Instagram Publishing is approved for production. Business Login for Instagram requests only instagram_business_basic and instagram_business_content_publish; availability still depends on an eligible Professional account and its granted scopes.",
  instagram_comments:
    "Instagram Comments is available to eligible Professional accounts after separate authorization for this service. Explicit replies, hide/unhide, and deletion of app-created replies are supported. Social Fanout does not auto-reply.",
  instagram_messages:
    "Instagram Messages is available to eligible Professional accounts after separate authorization for this service. Replies remain customer-initiated, text-only, and inside the standard 24-hour window; automatic replies, media replies, and Human Agent are not offered.",
  threads:
    "Meta approved Threads publishing for production on 2026-08-28, including threads_basic and threads_content_publish. Text and image publishing plus token renewal are live; availability still depends on the connected account, its granted scopes, and upstream API health.",
  pinterest:
    "Pinterest publishing is available with Standard access. Each Pin needs one image and a public Board you choose; it can also carry a title and a destination link. Pins publish immediately; scheduling is not available. Pinterest requires boards:read, boards:write, pins:read, and pins:write for creating Pins; Social Fanout never calls a Board mutation endpoint.",
  tiktok: "Public TikTok Direct Post is unavailable until TikTok approves it.",
  tiktok_comments:
    "TikTok Comments is unavailable for production use. Its separate app requires provider approval, an eligible account grant, and native comment/reply verification before activation. TikTok Business Messaging is not included.",
  youtube:
    "YouTube OAuth and resumable upload are implemented. YouTube remains Limited pending required Google/YouTube reviews and live upload verification.",
  linkedin:
    "LinkedIn member publishing is available for eligible connected profiles. LinkedIn access tokens expire; when the OAuth response does not include refresh access, the dashboard warns before expiry and the member reconnects periodically.",
  "linkedin-pages":
    "LinkedIn Page publishing works for Pages administered by the connected member under Development Tier. Refreshable Page connections renew on publish; Standard Tier review remains pending for unrestricted customer Page access.",
};

const DEFAULT_BLOCKERS: Partial<Record<ProviderId, ProviderReadinessBlocker>> = {
  tiktok_comments: {
    owner: "provider",
    label: "Waiting on TikTok",
    nextStep:
      "TikTok must approve the developer profile and dedicated app before an eligible account grant and native comment/reply verification can finish.",
  },
  tiktok: {
    owner: "provider",
    label: "TikTok public Direct Post",
    nextStep: "TikTok approval is required for public Direct Post.",
  },
  youtube: {
    owner: "mixed",
    label: "SocialFanout + Google",
    nextStep:
      "Google/YouTube review and SocialFanout live upload verification must finish before uploads open broadly.",
  },
  "linkedin-pages": {
    owner: "provider",
    label: "LinkedIn Pages",
    nextStep:
      "LinkedIn must grant Standard Tier before unrestricted customer Page access can open; administered Pages remain available under Development Tier.",
  },
};

function resolveReadinessBlocker(
  descriptor: ProviderDescriptor,
  status: ProviderReadinessStatus,
): ProviderReadinessBlocker | undefined {
  if (status === "production") return undefined;
  if (status === "unconfigured") {
    // TikTok does not issue this app's credentials until its upstream review
    // clears. Calling that a deployment omission would blame SocialFanout for
    // the provider gate that is preventing configuration in the first place.
    if (descriptor.id === "tiktok_comments") {
      return DEFAULT_BLOCKERS.tiktok_comments;
    }
    return {
      owner: "deployment",
      label: "Runtime setup required",
      nextStep:
        "Configure this provider in the current SocialFanout deployment before connecting an account.",
    };
  }
  return (
    DEFAULT_BLOCKERS[descriptor.id] ?? {
      owner: "unknown",
      label: "Restriction needs review",
      nextStep:
        "Review the readiness note and current provider evidence before promising availability.",
    }
  );
}

export type ProviderReadinessOverrides = Partial<
  Record<ProviderId, ProviderReadinessStatus>
>;

export type ProviderReadinessNoteOverrides = Partial<Record<ProviderId, string>>;

export type ResolveReadinessOptions = {
  overrides?: ProviderReadinessOverrides;
  notes?: ProviderReadinessNoteOverrides;
};

export function resolveProviderReadiness(
  descriptor: ProviderDescriptor,
  options: ResolveReadinessOptions = {},
): ProviderReadiness {
  const note = descriptor.id === "tiktok"
    ? DEFAULT_NOTES.tiktok
    : options.notes?.[descriptor.id] ?? DEFAULT_NOTES[descriptor.id];
  if (!descriptor.configured) {
    const status = "unconfigured" as const;
    return {
      status,
      label: READINESS_LABEL.unconfigured,
      sellableToday: false,
      blocker: resolveReadinessBlocker(descriptor, status),
      ...(note ? { note } : {}),
    };
  }
  const override = options.overrides?.[descriptor.id];
  const status: ProviderReadinessStatus =
    descriptor.id === "tiktok" && override === "production" ? "limited" :
      override ?? DEFAULT_READINESS[descriptor.id] ?? "production";
  const blocker = resolveReadinessBlocker(descriptor, status);
  return {
    status,
    label: descriptor.id === "linkedin-pages" && status === "limited"
      ? "Administered Pages"
      : READINESS_LABEL[status],
    sellableToday: computeSellableToday(descriptor, status),
    ...(blocker ? { blocker } : {}),
    // A note is an honesty signal, not a status-gated label: most notes
    // explain a non-production approval/verification gate (YouTube, TikTok
    // pre-approval), but some (YouTube's shared-quota ceiling) are real
    // "production" caveats about capacity, not access. Surface either kind
    // whenever one is defined.
    ...(note ? { note } : {}),
  };
}

const VALID_STATUSES: ReadonlySet<ProviderReadinessStatus> = new Set([
  "production",
  "limited",
  "sandbox",
  "unconfigured",
]);

export function parseReadinessStatus(
  value: string | undefined,
): ProviderReadinessStatus | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase() as ProviderReadinessStatus;
  return VALID_STATUSES.has(normalized) ? normalized : undefined;
}
