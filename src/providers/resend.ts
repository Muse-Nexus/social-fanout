import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
// Resend (email) publish provider.
//
// Lets a customer "publish" to platform "email" — the API ships the post
// as an email via Resend. Useful for newsletters / drips that share a
// queue with social posts.
//
// Request shape on POST /v1/publish:
//   { platform: "email", accountId: "<recipient or comma list>",
//     text: "<plain text body>", subject?: "<subject line>" }
//
// The accountId is the recipient email (or comma-separated list).
// If `subject` is omitted, the first line of `text` is used.

import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type { Provider, ProviderDescriptor } from "./types.js";

export type ResendProviderOptions = {
  apiKey?: string;
  fromEmail?: string;
  fetchImpl?: typeof fetch;
};

type ResendSendResponse = {
  id?: string;
  message?: string;
  name?: string;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "resend",
  name: "Resend (email)",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.resend,
    platforms: ["email"],
    supportsPublishText: true,
    supportsMedia: false,
    supportsSchedule: true,
  },
};

export function createResendProvider(
  options: ResendProviderOptions = {},
): Provider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const configured = Boolean(options.apiKey && options.fromEmail);

  return {
    descriptor: { ...descriptorBase, configured },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "email") {
        throw new Error(
          `Resend provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (!options.apiKey || !options.fromEmail) {
        throw new Error(
          "Resend provider is not configured. Set RESEND_API_KEY and RESEND_FROM_EMAIL.",
        );
      }

      const recipients = parseRecipients(request.accountId);
      if (recipients.length === 0) {
        throw new Error(
          "Email publish requires accountId to be a recipient email (or comma-separated list).",
        );
      }

      const text = (request.text ?? "").trim();
      if (!text) {
        throw new Error("Email publish requires text.");
      }

      const subject = request.subject?.trim() || deriveSubject(text);
      const html = textToBasicHtml(text);

      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: options.fromEmail,
          to: recipients,
          subject,
          text,
          html,
        }),
      });

      const json = (await response.json().catch(() => ({}))) as ResendSendResponse;

      if (!response.ok || !json.id) {
        const msg = json.message ?? json.name ?? `HTTP ${response.status}`;
        throw new Error(`Resend send failed: ${msg}`);
      }

      return {
        ok: true,
        provider: "resend",
        providerPostId: json.id,
        status: "published",
      };
    },
  };
}

function parseRecipients(accountId: string | undefined): string[] {
  if (!accountId) return [];
  return accountId
    .split(/[,;\s]+/)
    .map((value) => value.trim())
    .filter((value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
}

function deriveSubject(text: string): string {
  const firstLine = text.split("\n")[0]?.trim() ?? "";
  if (!firstLine) return "(no subject)";
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine;
}

function textToBasicHtml(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; line-height: 1.5; color: #1a1612;">${escaped
    .split(/\n{2,}/)
    .map((para) => `<p>${para.replace(/\n/g, "<br>")}</p>`)
    .join("")}</div>`;
}
