// Day-5-of-7 reverse-trial reminder.
//
// Once an hour the worker lists Free keys whose trial ends 48-72 hours from
// now (trial day 5 of 7), applies the eligibility rules below, and sends at
// most one reminder per key. It is OFF unless TRIAL_ENDING_EMAIL_MODE is set:
//
//   off      (default) no worker runs and nothing is read or sent
//   dry_run  evaluates eligibility and logs counts only; sends and writes nothing
//   send     sends, provided the mailer, LIFECYCLE_EMAIL_SECRET,
//            LIFECYCLE_EMAIL_POSTAL_ADDRESS and at least one explicit
//            TRIAL_ENDING_EMAIL_EXCLUDE email or user id are all configured
//
// Wire-up: call startTrialEndingEmailWorker(...) once from src/index.ts.

import type {
  ApiKeyListItem,
  ApiKeyStore,
  TrialKeyCandidate,
} from "./api-key-store.js";
import { isTrialActive } from "./api-key-store.js";
import type { ConnectionsStore } from "./connections-store.js";
import {
  canonicalEmail,
  type LifecycleEmailStore,
} from "./lifecycle-email-store.js";
import {
  createUnsubscribeToken,
  isUsableLifecycleSecret,
  unsubscribeUrl,
} from "./lifecycle-unsubscribe.js";
import {
  LIFECYCLE_EMAIL_REPLY_TO,
  renderTrialEndingEmail,
  TRIAL_ENDING_EMAIL_REF,
  type Mailer,
} from "./mailer.js";

export type TrialEndingEmailMode = "off" | "dry_run" | "send";

const HOUR_MS = 60 * 60 * 1000;
/** Trial day 5 of 7 = between 72h and 48h before trialExpiresAt. */
export const TRIAL_REMINDER_WINDOW = {
  earliestBeforeEndMs: 72 * HOUR_MS,
  latestBeforeEndMs: 48 * HOUR_MS,
} as const;

/** Keys whose first-touch ref starts with this get a personal check-in instead. */
export const PERSONAL_CHECK_IN_REF_PREFIX = "g1-dm-";
/** Addresses on these domains are always internal. */
export const INTERNAL_EMAIL_DOMAINS = ["socialfanout.com", "musenexus.studio"];
const MAX_SENDS_PER_TICK = 50;

export function parseTrialEndingEmailMode(
  value: string | undefined,
): TrialEndingEmailMode {
  const normalized = value?.trim().toLowerCase().replaceAll("-", "_");
  if (normalized === "send" || normalized === "dry_run") return normalized;
  return "off";
}

export type SubjectClass = "UNKNOWN" | "owner" | "test" | "external";

/** Reads `commercial_subject_classifications` for a batch of API key ids. */
export type SubjectClassifier = (
  apiKeyIds: readonly string[],
) => Promise<Map<string, SubjectClass>>;

export type LifecycleRecipient = {
  email?: string;
  emailConfirmed: boolean;
};

/** Resolves a Supabase auth user id to its account email. */
export type UserDirectory = (
  userId: string,
) => Promise<LifecycleRecipient | undefined>;

export type ExclusionList = {
  /** Canonical addresses (see canonicalEmail). */
  emails: Set<string>;
  domains: Set<string>;
  userIds: Set<string>;
};

/**
 * TRIAL_ENDING_EMAIL_EXCLUDE: comma/space separated owner or test accounts.
 * Entries may be full emails, "@domain" suffixes, or Supabase user ids.
 * Emails are compared in canonical form, so listing owner@gmail.com also
 * covers owner+test@gmail.com, o.wner@gmail.com and owner@googlemail.com.
 */
export function parseExclusionList(value: string | undefined): ExclusionList {
  const list: ExclusionList = {
    emails: new Set(),
    domains: new Set(INTERNAL_EMAIL_DOMAINS),
    userIds: new Set(),
  };
  for (const raw of (value ?? "").split(/[\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith("@")) list.domains.add(canonicalDomain(entry.slice(1)));
    else if (entry.includes("@")) list.emails.add(canonicalEmail(entry));
    else list.userIds.add(entry);
  }
  return list;
}

/** True when the list names at least one specific owner or test account. */
export function hasExplicitExclusions(list: ExclusionList): boolean {
  return list.emails.size > 0 || list.userIds.size > 0;
}

export function isExcludedEmail(email: string, list: ExclusionList): boolean {
  const canonical = canonicalEmail(email);
  if (list.emails.has(canonical)) return true;
  const domain = canonical.split("@")[1] ?? "";
  for (const excluded of list.domains) {
    if (domain === excluded || domain.endsWith(`.${excluded}`)) return true;
  }
  return false;
}

function canonicalDomain(domain: string): string {
  return domain === "googlemail.com" ? "gmail.com" : domain;
}

export type SkipReason =
  | "not_free_plan"
  | "billing_inactive"
  | "trial_not_active"
  | "outside_day5_window"
  | "no_owner"
  | "personal_check_in_ref"
  | "owner_or_test_subject"
  | "excluded_user"
  | "no_fingerprint"
  | "no_connections"
  | "already_claimed"
  | "user_has_paid_key"
  | "opted_out"
  | "no_confirmed_email"
  | "excluded_email"
  | "comp_recipient"
  | "claim_lost"
  | "lookup_failed";

/**
 * Pure checks that need no network. Returns the first reason the key must be
 * skipped, or undefined when the remaining (store-backed) checks should run.
 */
export function precheckTrialCandidate(
  candidate: TrialKeyCandidate,
  context: {
    now: Date;
    subjectClass?: SubjectClass;
    exclusions: ExclusionList;
  },
): SkipReason | undefined {
  const { billing } = candidate;
  if (billing.plan !== "free") return "not_free_plan";
  if (billing.status !== "active") return "billing_inactive";
  if (!isTrialActive(billing, context.now)) return "trial_not_active";
  const endsAt = Date.parse(billing.trialExpiresAt ?? "");
  const remaining = endsAt - context.now.getTime();
  if (
    remaining > TRIAL_REMINDER_WINDOW.earliestBeforeEndMs ||
    remaining <= TRIAL_REMINDER_WINDOW.latestBeforeEndMs
  ) {
    return "outside_day5_window";
  }
  if (!candidate.userId) return "no_owner";
  if (
    candidate.acquisitionRef
      ?.trim()
      .toLowerCase()
      .startsWith(PERSONAL_CHECK_IN_REF_PREFIX)
  ) {
    return "personal_check_in_ref";
  }
  if (isOwnerOrTest(context.subjectClass)) {
    return "owner_or_test_subject";
  }
  if (context.exclusions.userIds.has(candidate.userId.toLowerCase())) {
    return "excluded_user";
  }
  if (!candidate.keyFingerprint) return "no_fingerprint";
  return undefined;
}

/**
 * A user who holds a paid subscription on any key is not sent an upgrade
 * reminder. `unpaid` counts: that customer has a card and a subscription with a
 * payment problem, not a reason to be pitched Builder.
 */
export function hasPaidKey(keys: readonly ApiKeyListItem[]): boolean {
  return keys.some(
    (key) =>
      key.billing.plan !== "free" &&
      (key.billing.status === "active" ||
        key.billing.status === "trialing" ||
        key.billing.status === "past_due" ||
        key.billing.status === "unpaid"),
  );
}

function isOwnerOrTest(subjectClass: SubjectClass | undefined): boolean {
  return subjectClass === "owner" || subjectClass === "test";
}

export type TrialEndingEmailOptions = {
  mode: TrialEndingEmailMode;
  apiKeyStore: ApiKeyStore;
  connectionsStore: ConnectionsStore;
  lifecycleEmailStore: LifecycleEmailStore;
  classifySubjects: SubjectClassifier;
  resolveUser: UserDirectory;
  mailer?: Mailer;
  exclusions: ExclusionList;
  lifecycleSecret?: string;
  postalAddress?: string;
  /** Origin for the unsubscribe link, e.g. https://socialfanout.com */
  publicBaseUrl: string;
  now?: () => Date;
  log?: (line: Record<string, unknown>) => void;
};

export type TrialEndingEmailSummary = {
  mode: TrialEndingEmailMode;
  candidates: number;
  eligible: number;
  sent: number;
  failed: number;
  skipped: Partial<Record<SkipReason, number>>;
  /** Present when send mode refused to run; nothing was read or sent. */
  blocked?: string;
  /** Dry run only: what send mode would need first, or "ready". */
  sendReadiness?: string;
};

/** Why send mode cannot run, or undefined when it can. */
export function sendModeBlocker(
  options: Pick<
    TrialEndingEmailOptions,
    | "mailer"
    | "lifecycleSecret"
    | "postalAddress"
    | "exclusions"
  >,
): string | undefined {
  if (!options.mailer?.isConfigured()) return "mailer_not_configured";
  if (!isUsableLifecycleSecret(options.lifecycleSecret)) {
    return "lifecycle_secret_missing";
  }
  if (!options.postalAddress?.trim()) return "postal_address_missing";
  // Most keys carry no owner/test label, so the operator must name their own
  // and test accounts before anything is sent.
  if (!hasExplicitExclusions(options.exclusions)) {
    return "exclusion_list_empty";
  }
  return undefined;
}

export async function runTrialEndingEmailSweep(
  options: TrialEndingEmailOptions,
): Promise<TrialEndingEmailSummary> {
  const summary: TrialEndingEmailSummary = {
    mode: options.mode,
    candidates: 0,
    eligible: 0,
    sent: 0,
    failed: 0,
    skipped: {},
  };
  if (options.mode === "off") return summary;
  const blocker = sendModeBlocker(options);
  if (options.mode === "send" && blocker) {
    summary.blocked = blocker;
    return summary;
  }
  if (options.mode === "dry_run") summary.sendReadiness = blocker ?? "ready";
  const lister = options.apiKeyStore.listTrialKeysExpiringBetween;
  if (!lister) {
    summary.blocked = "store_cannot_list_trials";
    return summary;
  }

  const now = options.now?.() ?? new Date();
  const candidates = await lister.call(
    options.apiKeyStore,
    new Date(now.getTime() + TRIAL_REMINDER_WINDOW.latestBeforeEndMs),
    new Date(now.getTime() + TRIAL_REMINDER_WINDOW.earliestBeforeEndMs),
  );
  summary.candidates = candidates.length;
  if (candidates.length === 0) return summary;

  const subjects = await options.classifySubjects(
    candidates.map((candidate) => candidate.id),
  );
  const skip = (reason: SkipReason) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };


  for (const candidate of candidates) {
    const precheck = precheckTrialCandidate(candidate, {
      now,
      subjectClass: subjects.get(candidate.id),
      exclusions: options.exclusions,
    });
    if (precheck) {
      skip(precheck);
      continue;
    }
    try {
      const userId = candidate.userId!;
      const connections = await options.connectionsStore.list(
        candidate.keyFingerprint!,
      );
      if (connections.length < 1) {
        skip("no_connections");
        continue;
      }
      if (
        await options.lifecycleEmailStore.hasClaim(
          "trial_ending_day5",
          candidate.id,
        )
      ) {
        skip("already_claimed");
        continue;
      }
      const userKeys = await options.apiKeyStore.list(userId);
      if (hasPaidKey(userKeys)) {
        skip("user_has_paid_key");
        continue;
      }
      // An owner or test label on any of the user's keys covers the account.
      const otherKeyIds = userKeys
        .map((key) => key.id)
        .filter((id) => id !== candidate.id);
      if (otherKeyIds.length > 0) {
        const classes = await options.classifySubjects(otherKeyIds);
        if (otherKeyIds.some((id) => isOwnerOrTest(classes.get(id)))) {
          skip("owner_or_test_subject");
          continue;
        }
      }
      if (await options.lifecycleEmailStore.isOptedOut(userId)) {
        skip("opted_out");
        continue;
      }
      const recipient = await options.resolveUser(userId);
      if (!recipient?.email || !recipient.emailConfirmed) {
        skip("no_confirmed_email");
        continue;
      }
      if (isExcludedEmail(recipient.email, options.exclusions)) {
        skip("excluded_email");
        continue;
      }
      if (await options.lifecycleEmailStore.isCompRecipient(recipient.email)) {
        skip("comp_recipient");
        continue;
      }

      summary.eligible += 1;
      if (options.mode !== "send") continue;
      if (summary.sent + summary.failed >= MAX_SENDS_PER_TICK) continue;


      const token = createUnsubscribeToken(
        { userId, apiKeyId: candidate.id },
        options.lifecycleSecret!,
      );
      const rendered = renderTrialEndingEmail({
        keyName: candidate.name,
        trialExpiresAt: candidate.billing.trialExpiresAt!,
        unsubscribeUrl: unsubscribeUrl(options.publicBaseUrl, token),
        postalAddress: options.postalAddress!,
      });

      const claimed = await options.lifecycleEmailStore.claim({
        kind: "trial_ending_day5",
        apiKeyId: candidate.id,
        userId,
        userEmail: recipient.email,
        ref: TRIAL_ENDING_EMAIL_REF,
        variant: rendered.variant,
      });
      if (!claimed) {
        skip("claim_lost");
        continue;
      }

      try {
        const result = await options.mailer!.send({
          to: recipient.email,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          replyTo: LIFECYCLE_EMAIL_REPLY_TO,
          headers: rendered.headers,
        });
        summary.sent += 1;
        await options.lifecycleEmailStore
          .recordOutcome({
            kind: "trial_ending_day5",
            apiKeyId: candidate.id,
            status: "sent",
            providerMessageId: result.id,
          })
          .catch(() => undefined);
      } catch (error) {
        // At most once: the claim stays, so a failed send is never retried
        // automatically. The failure row lets an operator follow up by hand.
        summary.failed += 1;
        await options.lifecycleEmailStore
          .recordOutcome({
            kind: "trial_ending_day5",
            apiKeyId: candidate.id,
            status: "failed",
            reason: error instanceof Error ? error.message : String(error),
          })
          .catch(() => undefined);
      }
    } catch {
      // One unreadable candidate must not block the rest of the tick.
      skip("lookup_failed");
    }
  }
  return summary;
}

export function startTrialEndingEmailWorker(
  options: TrialEndingEmailOptions & { intervalMs?: number },
): () => void {
  const log =
    options.log ??
    ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  if (options.mode === "off") {
    return () => undefined;
  }
  const intervalMs = options.intervalMs ?? HOUR_MS;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runTrialEndingEmailSweep(options);
      // Counts only: never log addresses, key ids or names.
      log({ event: "trial_ending_email_tick", ...summary });
    } catch (error) {
      log({
        event: "trial_ending_email_tick_failed",
        mode: options.mode,
        message: error instanceof Error ? error.message : "unknown error",
      });
    } finally {
      running = false;
    }
  };
  const handle = setInterval(tick, intervalMs);
  handle.unref?.();
  void tick();
  return () => clearInterval(handle);
}

export type SupabaseLifecycleDirectoryOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

/** Service-role read of commercial_subject_classifications. */
export function createSupabaseSubjectClassifier(
  options: SupabaseLifecycleDirectoryOptions,
): SubjectClassifier {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (apiKeyIds) => {
    const result = new Map<string, SubjectClass>();
    const ids = [...new Set(apiKeyIds.filter(Boolean))];
    for (let index = 0; index < ids.length; index += 100) {
      const batch = ids.slice(index, index + 100);
      const list = batch.map((id) => encodeURIComponent(`"${id}"`)).join(",");
      const response = await fetchImpl(
        `${baseUrl}/rest/v1/commercial_subject_classifications?select=api_key_id,subject_class&api_key_id=in.(${list})`,
        {
          method: "GET",
          headers: {
            apikey: options.serviceRoleKey,
            Authorization: `Bearer ${options.serviceRoleKey}`,
          },
        },
      );
      if (!response.ok) {
        throw new Error(
          `Subject classification read failed: ${response.status}`,
        );
      }
      const rows = (await response.json()) as Array<{
        api_key_id?: unknown;
        subject_class?: unknown;
      }>;
      for (const row of rows) {
        if (
          typeof row.api_key_id === "string" &&
          (row.subject_class === "UNKNOWN" ||
            row.subject_class === "owner" ||
            row.subject_class === "test" ||
            row.subject_class === "external")
        ) {
          result.set(row.api_key_id, row.subject_class);
        }
      }
    }
    return result;
  };
}

/** Service-role read of a Supabase Auth user's email via the admin API. */
export function createSupabaseUserDirectory(
  options: SupabaseLifecycleDirectoryOptions,
): UserDirectory {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (userId) => {
    const response = await fetchImpl(
      `${baseUrl}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
      {
        method: "GET",
        headers: {
          apikey: options.serviceRoleKey,
          Authorization: `Bearer ${options.serviceRoleKey}`,
        },
      },
    );
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`Auth user read failed: ${response.status}`);
    }
    const body = (await response.json()) as {
      email?: unknown;
      email_confirmed_at?: unknown;
    } | null;
    if (!body) return undefined;
    return {
      ...(typeof body.email === "string" && body.email
        ? { email: body.email }
        : {}),
      emailConfirmed: typeof body.email_confirmed_at === "string",
    };
  };
}
