/**
 * Lightweight mailer wrapping the Resend HTTP API. We use Resend for both
 * internal transactional email (welcome / key delivery / billing notices)
 * and as a first-class publish provider channel.
 *
 * No npm dependency on `resend` — we hit the REST endpoint directly so the
 * server stays dependency-light and the same code can be reused from the
 * provider layer.
 */

import { entitlementsForPlan } from "./api-key-store.js";
import {
  BUILDER_LIST_PRICE_CENTS,
  PRO_LIST_PRICE_CENTS,
} from "./billing-promotions.js";
import {
  X_LINK_PACK_CREDITS,
  X_LINK_PACK_PRICE_CENTS,
  X_TEXT_MONTHLY_LIMIT,
} from "./x-usage-store.js";

export type ResendEnv = {
  apiKey?: string;
  fromEmail?: string;
};

export type SendEmailRequest = {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  from?: string;
  replyTo?: string;
  /** Extra RFC 5322 headers, e.g. List-Unsubscribe. */
  headers?: Record<string, string>;
};

export type SendEmailResult = {
  id: string;
};

export type Mailer = {
  /** True if RESEND_API_KEY is configured. */
  isConfigured(): boolean;
  send(request: SendEmailRequest): Promise<SendEmailResult>;
};

export function createResendMailer(
  env: ResendEnv,
  fetchImpl: typeof fetch = fetch,
): Mailer {
  return {
    isConfigured() {
      return Boolean(env.apiKey && env.fromEmail);
    },
    async send(request) {
      if (!env.apiKey || !env.fromEmail) {
        throw new Error(
          "RESEND_API_KEY and RESEND_FROM_EMAIL must be set to send email.",
        );
      }
      const body = {
        from: request.from ?? env.fromEmail,
        to: Array.isArray(request.to) ? request.to : [request.to],
        subject: request.subject,
        html: request.html,
        ...(request.text ? { text: request.text } : {}),
        ...(request.replyTo ? { reply_to: request.replyTo } : {}),
        ...(request.headers && Object.keys(request.headers).length > 0
          ? { headers: request.headers }
          : {}),
      };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const response = await fetchImpl("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const json = (await response.json().catch(() => null)) as
          | { id?: string; message?: string }
          | null;
        if (!response.ok) {
          const message =
            (json &&
              (json.message || (json as Record<string, unknown>).error)) ||
            response.statusText;
          throw new Error(
            `Resend send failed: ${response.status} ${String(message)}`,
          );
        }
        if (!json || typeof json.id !== "string") {
          throw new Error("Resend send returned no id");
        }
        return { id: json.id };
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error("Resend send timed out after 15000ms");
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type KeyDeliveryEmail = {
  email: string;
  apiKey: string;
  keyName: string;
  plan: string;
  dashboardUrl?: string;
  trialExpiresAt?: string;
};

export function renderKeyDeliveryEmail(
  delivery: KeyDeliveryEmail,
): { subject: string; html: string; text: string } {
  const dashboardUrl = delivery.dashboardUrl ?? "https://socialfanout.com/dashboard";
  const trialEnd = readableDate(delivery.trialExpiresAt);
  const hasReverseTrial = delivery.plan === "free" && Boolean(trialEnd);
  // A new account's key is on the 7-day trial, so call it that; "Free" here
  // contradicted the signup page's promise.
  const keyLabel = hasReverseTrial ? "trial" : capitalize(delivery.plan);
  const subject = `Your Social Fanout ${keyLabel} API key`;
  const builderPrice = formatUsd(BUILDER_LIST_PRICE_CENTS);
  const proPrice = formatUsd(PRO_LIST_PRICE_CENTS);
  const plansUrl = "https://socialfanout.com/signup?ref=g1-welcome";
  const text = [
    `Welcome to Social Fanout.`,
    ``,
    `Your ${keyLabel} API key (${delivery.keyName}):`,
    ``,
    `    ${delivery.apiKey}`,
    ``,
    `Save it now — we don't store it in plaintext and can't show it again.`,
    ``,
    ...(hasReverseTrial
      ? [
          `Your 7-day trial is live: every available destination, comments and messages, and up to 300 posts through ${trialEnd}.`,
          `After that, posting pauses until you pick a plan. Your key and connected accounts stay.`,
          ``,
        ]
      : []),
    `Get to your first receipt:`,
    `  1. Open the guided setup: ${dashboardUrl}`,
    `  2. Connect two available destinations.`,
    `  3. Validate privately, then publish once to receive a result per destination.`,
    ``,
    ...(hasReverseTrial
      ? [
          `Keep going after the trial with Builder (${builderPrice}/month) or Pro with comments and messages (${proPrice}/month):`,
          plansUrl,
          ``,
        ]
      : []),
    ``,
    `If you didn't sign up, reply to this email and we'll revoke the key.`,
    ``,
    `— Social Fanout`,
  ].join("\n");

  const html = `<!doctype html>
<html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#18201f;color:#f7f2ec;padding:24px;">
  <div style="max-width:600px;margin:0 auto;background:#202827;border:1px solid rgba(247,242,236,.14);border-radius:16px;padding:32px;">
    <div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#2fb7a8;margin-bottom:10px;">One request. Multiple native receipts.</div>
    <h1 style="font-size:24px;margin:0 0 16px 0;">Welcome to Social<span style="color:#ff6f61">Fanout</span></h1>
    <p style="margin:0 0 16px 0;color:#d8d2ca;">Your <strong style="color:#f7f2ec">${escapeHtml(keyLabel)}</strong> API key (<code>${escapeHtml(delivery.keyName)}</code>):</p>
    <pre style="background:#18201f;color:#75d8cf;padding:16px;border:1px solid rgba(47,183,168,.35);border-radius:10px;overflow-x:auto;font-size:13px;"><code>${escapeHtml(delivery.apiKey)}</code></pre>
    <p style="margin:16px 0;color:#d8d2ca;font-size:14px;"><strong style="color:#f7f2ec">Save it now.</strong> We hash keys at rest and cannot show this again. Lose it and you'll need to mint a new one.</p>
    ${
      hasReverseTrial
        ? `<div style="margin:22px 0;padding:16px;border:1px solid rgba(216,179,92,.45);border-radius:12px;background:rgba(216,179,92,.10);">
      <strong style="color:#e6c977;">Your 7-day trial is live.</strong>
      <p style="margin:7px 0 0;color:#d8d2ca;font-size:14px;line-height:1.5;">Use every available destination, comments and messages, and up to 300 posts through ${escapeHtml(trialEnd!)}. After that, posting pauses until you pick a plan. Your key and connected accounts stay.</p>
    </div>`
        : ""
    }
    <h2 style="font-size:17px;margin:24px 0 10px;">Get your first fan-out receipt</h2>
    <ol style="margin:0;padding-left:22px;color:#d8d2ca;font-size:14px;line-height:1.65;">
      <li>Open the guided setup.</li>
      <li>Connect two available destinations.</li>
      <li>Validate privately, then publish once and inspect every receipt.</li>
    </ol>
    <p style="margin:20px 0;"><a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;background:#ff6f61;color:#18201f;padding:11px 19px;border-radius:8px;text-decoration:none;font-weight:700;">Start guided setup</a></p>
    ${
      hasReverseTrial
        ? `<p style="margin:24px 0 0;padding-top:20px;border-top:1px solid rgba(247,242,236,.12);color:#d8d2ca;font-size:14px;line-height:1.5;">After you see it work, <a href="${plansUrl}" style="color:#75d8cf;font-weight:700;">keep going with Builder for ${builderPrice}/month</a>, or Pro with comments and messages for ${proPrice}/month.</p>`
        : ""
    }
    <p style="margin:24px 0 0 0;font-size:12px;color:#9aa5a2;">Didn't sign up? Reply to this email and we'll revoke the key.</p>
  </div>
</body></html>`;

  return { subject, html, text };
}

/**
 * Who signs the comp-offer email, judged from this instance's own
 * PUBLIC_BASE_URL (not a link inside the email, which can fall back to the
 * hosted site). EMAIL_SIGNOFF wins when set. Otherwise the founder signs only
 * on the hosted service, so a self-hosted copy never sends mail in his name.
 */
export function compOfferSignoff(): { name: string; reply: string } {
  const configured = process.env.EMAIL_SIGNOFF?.trim();
  if (configured) return { name: configured, reply: "Reply and tell us what you're building." };
  let host = "";
  try {
    host = new URL(process.env.PUBLIC_BASE_URL ?? "").hostname;
  } catch {
    host = "";
  }
  return /^(?:www\.)?socialfanout\.com$/.test(host)
    ? { name: "Mark, Social Fanout", reply: "Reply and tell me what you're building — I read every one." }
    : { name: "The Social Fanout team", reply: "Reply and tell us what you're building." };
}

/**
 * Outreach email for comped keys — e.g. warm-list leads we hand a Builder
 * plan to. Leads with the key + a 60-second Bluesky quickstart (the one
 * connector that works with no provider approval), and invites a reply.
 */
export function renderCompOfferEmail(
  delivery: KeyDeliveryEmail,
): { subject: string; html: string; text: string } {
  const planLabel = capitalize(delivery.plan);
  const subject = `Your Social Fanout ${planLabel} key — on us`;
  const dashboardUrl =
    delivery.dashboardUrl ?? "https://socialfanout.com/dashboard";
  const signoff = compOfferSignoff();
  const text = [
    `Welcome to Social Fanout.`,
    ``,
    `You're on the early list, so here's a ${planLabel} plan key on us — no card, nothing to pay.`,
    ``,
    `Your API key (${delivery.keyName}):`,
    ``,
    `    ${delivery.apiKey}`,
    ``,
    `Start with Bluesky — no provider app review:`,
    `  1. Connect Bluesky in the dashboard: ${dashboardUrl}`,
    `  2. Send one publish request:`,
    ``,
    `     curl https://socialfanout.com/v1/publish \\`,
    `       -H "x-api-key: ${delivery.apiKey}" \\`,
    `       -H "content-type: application/json" \\`,
    `       -d '{"text":"hello from Social Fanout","targets":["bluesky"]}'`,
    ``,
    `Add currently available, connected targets such as x or discord. The`,
    `request returns one result per target; provider access still applies.`,
    ``,
    signoff.reply,
    ``,
    `— ${signoff.name}`,
  ].join("\n");

  const html = `<!doctype html>
<html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f5f0e8;color:#1a1612;padding:24px;">
  <div style="max-width:560px;margin:0 auto;background:#ede8dc;border:1px solid #1a1612;border-radius:8px;padding:32px;">
    <h1 style="font-size:22px;margin:0 0 16px 0;">Welcome to Social<span style="color:#c8440a">Fanout</span></h1>
    <p style="margin:0 0 16px 0;">You're on the early list, so here's a <strong>${escapeHtml(planLabel)}</strong> plan key on us — no card, nothing to pay.</p>
    <p style="margin:0 0 8px 0;font-size:14px;color:#5c5244;">Your API key (<code>${escapeHtml(delivery.keyName)}</code>):</p>
    <pre style="background:#1a1612;color:#ede8dc;padding:16px;border-radius:6px;overflow-x:auto;font-size:13px;"><code>${escapeHtml(delivery.apiKey)}</code></pre>
    <p style="margin:20px 0 8px 0;font-weight:600;">Start with Bluesky — no provider app review:</p>
    <ol style="margin:0 0 16px 0;padding-left:20px;font-size:14px;color:#1a1612;">
      <li style="margin-bottom:6px;">Connect Bluesky in the <a href="${escapeHtml(dashboardUrl)}" style="color:#c8440a;">dashboard</a>.</li>
      <li>Send one publish request:</li>
    </ol>
    <pre style="background:#1a1612;color:#ede8dc;padding:16px;border-radius:6px;overflow-x:auto;font-size:12px;line-height:1.6;"><code>curl https://socialfanout.com/v1/publish \\
  -H "x-api-key: ${escapeHtml(delivery.apiKey)}" \\
  -H "content-type: application/json" \\
  -d '{"text":"hello from Social Fanout","targets":["bluesky"]}'</code></pre>
    <p style="margin:16px 0;font-size:14px;color:#5c5244;">Add currently available, connected targets such as <code>x</code> or <code>discord</code>. The request returns one result per target; provider access still applies.</p>
    <p style="margin:16px 0;"><a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;background:#c8440a;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600;">Open dashboard</a></p>
    <p style="margin:24px 0 0 0;font-size:13px;color:#5c5244;">${escapeHtml(signoff.reply)}<br />— ${escapeHtml(signoff.name)}</p>
  </div>
</body></html>`;

  return { subject, html, text };
}

export const TRIAL_ENDING_EMAIL_REF = "g1-trial-email";
export const TRIAL_ENDING_UPGRADE_URL =
  "https://socialfanout.com/signup?ref=g1-trial-email";
export const LIFECYCLE_EMAIL_REPLY_TO = "hello@socialfanout.com";

export type TrialEndingEmail = {
  keyName: string;
  /** ISO timestamp from billing.trialExpiresAt. */
  trialExpiresAt: string;
  unsubscribeUrl: string;
  /** Sender's physical postal address for the footer. */
  postalAddress: string;
  /** Whether Stripe reported the RIDEORDIE promotion code active at send time. */
  /** Ignored since RIDEORDIE was retired; reminders always quote list prices. */
  promoActive?: boolean;
};

export type RenderedTrialEndingEmail = {
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
  upgradeUrl: string;
  variant: "founder_rate" | "list_price";
};

/**
 * Day-5-of-7 reverse-trial reminder. Every limit and price is derived from the
 * same constants that enforce entitlements and build the Stripe coupon, so the
 * copy cannot drift from what the key will actually get.
 */
export function renderTrialEndingEmail(
  input: TrialEndingEmail,
): RenderedTrialEndingEmail {
  const endsAt = new Date(input.trialExpiresAt);
  if (Number.isNaN(endsAt.getTime())) {
    throw new Error("renderTrialEndingEmail needs a valid trialExpiresAt.");
  }
  if (!input.postalAddress.trim()) {
    throw new Error("renderTrialEndingEmail needs a postal address.");
  }
  const builder = entitlementsForPlan("builder");
  const builderPublishes = formatCount(builder.monthlyPublishLimit);
  const builderPrice = formatUsd(BUILDER_LIST_PRICE_CENTS);
  const proPrice = formatUsd(PRO_LIST_PRICE_CENTS);
  // RIDEORDIE is retired: every reminder quotes list prices.
  const upgradeUrl = TRIAL_ENDING_UPGRADE_URL;
  const keyName = plainKeyName(input.keyName);
  const shortDate = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(endsAt);
  const longDate = readableDate(input.trialExpiresAt)!;
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  }).format(endsAt);
  const xFootnote = `X has its own allowance on every plan: ${X_TEXT_MONTHLY_LIMIT} text-only posts a month per key, and linked X posts use Link Pack credits (${X_LINK_PACK_CREDITS} for ${formatUsd(X_LINK_PACK_PRICE_CENTS)}). Availability depends on provider approval and each account's permissions.`;
  const ctaLabel = "Pick a plan";
  const pauseLine =
    "After the trial, posting from this key pauses until you pick a plan. Your key and connected accounts stay, and nothing is deleted.";
  const sameKeyLine = `When you check out signed in with this email address, the plan applies to the key you already use, so your connected accounts stay connected. If you have more than one key, choose "${keyName}".`;

  const subject = `Your Social Fanout trial ends ${shortDate}`;
  const preheader = "No card needed and no automatic charge. Pick a plan to keep posting after the trial.";

  const text = [
    `Hi,`,
    ``,
    `The 7-day trial on your Social Fanout key "${keyName}" ends ${longDate} at ${time} UTC.`,
    ``,
    NO_CHARGE_LINE,
    ``,
    pauseLine,
    ``,
    `Builder, ${builderPrice}/month:`,
    `- Every available destination`,
    `- ${builderPublishes} posts a month`,
    `- Dashboard, REST API and MCP`,
    ``,
    `Pro, ${proPrice}/month:`,
    `- Everything in Builder`,
    `- Comments, replies and messages`,
    ``,
    `${ctaLabel}:`,
    upgradeUrl,
    ``,
    sameKeyLine,
    ``,
    xFootnote,
    ``,
    `Questions? Reply to this email.`,
    ``,
    `Social Fanout`,
    ``,
    `--`,
    `You're receiving this because you started a Social Fanout trial. This is the only trial reminder we send.`,
    `Unsubscribe: ${input.unsubscribeUrl}`,
    `Muse Nexus LLC, ${input.postalAddress.trim()}`,
  ].join("\n");

  const muted = "color:#d8d2ca;font-size:14px;line-height:1.55;";
  const html = `<!doctype html>
<html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#18201f;color:#f7f2ec;padding:24px;">
  <span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</span>
  <div style="max-width:600px;margin:0 auto;background:#202827;border:1px solid rgba(247,242,236,.14);border-radius:16px;padding:32px;">
    <h1 style="font-size:22px;margin:0 0 14px 0;">Your trial ends ${escapeHtml(longDate)}</h1>
    <p style="margin:0 0 14px 0;${muted}">The 7-day trial on your key <code>${escapeHtml(keyName)}</code> ends ${escapeHtml(longDate)} at ${escapeHtml(time)} UTC. ${escapeHtml(NO_CHARGE_LINE)}</p>
    <p style="margin:0 0 14px 0;${muted}">${escapeHtml(pauseLine)}</p>
    <h2 style="font-size:16px;margin:22px 0 8px;">Builder, ${escapeHtml(builderPrice)}/month</h2>
    <ul style="margin:0;padding-left:20px;${muted}">
      <li>Every available destination</li>
      <li>${escapeHtml(builderPublishes)} posts a month</li>
      <li>Dashboard, REST API and MCP</li>
    </ul>
    <h2 style="font-size:16px;margin:22px 0 8px;">Pro, ${escapeHtml(proPrice)}/month</h2>
    <ul style="margin:0;padding-left:20px;${muted}">
      <li>Everything in Builder</li>
      <li>Comments, replies and messages</li>
    </ul>
    <p style="margin:22px 0 16px;"><a href="${escapeHtml(upgradeUrl)}" style="display:inline-block;background:#ff6f61;color:#18201f;padding:11px 19px;border-radius:8px;text-decoration:none;font-weight:700;">${escapeHtml(ctaLabel)}</a></p>
    <p style="margin:0 0 14px;${muted}">${escapeHtml(sameKeyLine)}</p>
    <p style="margin:0 0 14px;color:#9aa5a2;font-size:13px;line-height:1.5;">${escapeHtml(xFootnote)}</p>
    <p style="margin:0 0 0;${muted}">Questions? Reply to this email.<br />Social Fanout</p>
    <p style="margin:24px 0 0;padding-top:16px;border-top:1px solid rgba(247,242,236,.12);color:#9aa5a2;font-size:12px;line-height:1.5;">You're receiving this because you started a Social Fanout trial. This is the only trial reminder we send.<br /><a href="${escapeHtml(input.unsubscribeUrl)}" style="color:#75d8cf;">Unsubscribe</a><br />Muse Nexus LLC, ${escapeHtml(input.postalAddress.trim())}</p>
  </div>
</body></html>`;

  return {
    subject,
    html,
    text,
    headers: {
      "List-Unsubscribe": `<${input.unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    upgradeUrl,
    variant: "list_price",
  };
}

/** True for every recipient, including one who holds a card for another plan. */
const NO_CHARGE_LINE =
  "This trial didn't need a card and there's no automatic charge, so there's nothing to cancel.";


function formatUsd(cents: number): string {
  return cents % 100 === 0
    ? `$${cents / 100}`
    : `$${(cents / 100).toFixed(2)}`;
}

function formatCount(value: number | null): string {
  if (value === null) throw new Error("Expected a finite plan limit.");
  return value.toLocaleString("en-US");
}

/** Key names are customer-chosen; keep them single-line and short in email. */
function plainKeyName(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f"]+/g, " ").trim();
  const name = cleaned || "your key";
  return name.length > 60 ? `${name.slice(0, 57)}...` : name;
}

function capitalize(value: string): string {
  if (!value) return value;
  return value[0].toUpperCase() + value.slice(1).toLowerCase();
}

function readableDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
