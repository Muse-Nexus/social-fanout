/**
 * Classifies a publish failure so the API, dashboard, and external monitors can
 * route it: is it the customer's to fix (reconnect/repair), the provider/platform's
 * constraint, or a transient blip worth an automatic retry?
 *
 * Pure + dependency-free so it can run on the publish path, in the replay route,
 * and (mirrored) in the Live Ops sidebar.
 */
export type PublishErrorSeverity = "recoverable" | "external" | "human";

export type ClassifiedPublishError = {
  /** recoverable = transient (retry); external = provider/platform constraint; human = needs the account owner. */
  severity: PublishErrorSeverity;
  /** Short, plain-English next step for the operator. */
  action: string;
  /** True only when an automatic retry is reasonable. */
  retryable: boolean;
};

export type ClassifyPublishErrorOptions = {
  /** Upstream HTTP status, when known (e.g. parsed off a Graph API error). */
  status?: number;
};

function includesAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

const EXTERNAL_NEEDLES = [
  "apps with trial access",
  "missing scope",
  "insufficient scope",
  "boards:write",
  "rate limit",
  "rate_limit",
  "too many requests",
] as const;

const RECOVERABLE_NEEDLES = [
  "session has expired",
  "spam_risk_too_many_pending",
  "econnreset",
  "etimedout",
  "fetch failed",
  "network",
  "timed out",
  "timeout",
  "temporarily unavailable",
  "try again",
] as const;

const HUMAN_NEEDLES = [
  "invalid identifier or password",
  "app password",
  "credentials not found",
  "igaccountid",
  "connectionid",
  "invalid credentials",
  "unauthorized",
  "invalid oauth",
  "access token",
  "permission",
  "not authorized",
] as const;

export function classifyPublishError(
  message: string,
  opts: ClassifyPublishErrorOptions = {},
): ClassifiedPublishError {
  const text = String(message ?? "").toLowerCase();
  const status = opts.status;

  // External: provider/platform constraints — config or quota, not our bug.
  if (status === 429 || includesAny(text, EXTERNAL_NEEDLES)) {
    return {
      severity: "external",
      action:
        "Provider/platform constraint (access tier, scope, or rate limit). Adjust app config or wait, then retry.",
      retryable: false,
    };
  }

  // Recoverable: transient — safe to auto-retry.
  if (
    (typeof status === "number" && status >= 500 && status <= 599) ||
    includesAny(text, RECOVERABLE_NEEDLES)
  ) {
    return {
      severity: "recoverable",
      action: "Transient failure — retry shortly.",
      retryable: true,
    };
  }

  // Human: credentials/permission/request problems the account owner must fix.
  if (status === 401 || status === 403 || includesAny(text, HUMAN_NEEDLES)) {
    return {
      severity: "human",
      action: "Reconnect the account or fix the request, then retry.",
      retryable: false,
    };
  }

  return {
    severity: "human",
    action: "Review the request and account configuration before retrying.",
    retryable: false,
  };
}
