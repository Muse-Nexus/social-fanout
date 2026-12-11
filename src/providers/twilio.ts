import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
// Twilio (SMS) publish provider.
//
// Publishes to platform "sms" by sending an SMS via Twilio's Messages API.
//
// POST /v1/publish:
//   { platform: "sms", accountId: "<E.164 phone, e.g. +14155551212>",
//     text: "<message body>" }
//
// Configuration: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER.

import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type { Provider, ProviderDescriptor } from "./types.js";

export type TwilioProviderOptions = {
  accountSid?: string;
  authToken?: string;
  fromNumber?: string;
  fetchImpl?: typeof fetch;
};

type TwilioMessageResponse = {
  sid?: string;
  status?: string;
  error_message?: string;
  message?: string;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "twilio",
  name: "Twilio (SMS)",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.twilio,
    platforms: ["sms"],
    supportsPublishText: true,
    supportsMedia: false,
    supportsSchedule: false,
  },
};

const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const MAX_SMS_LENGTH = 1600;

export function createTwilioProvider(
  options: TwilioProviderOptions = {},
): Provider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const configured = Boolean(
    options.accountSid && options.authToken && options.fromNumber,
  );

  return {
    descriptor: { ...descriptorBase, configured },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "sms") {
        throw new Error(
          `Twilio provider cannot publish to platform "${request.platform}"`,
        );
      }
      if (!options.accountSid || !options.authToken || !options.fromNumber) {
        throw new Error(
          "Twilio provider is not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER.",
        );
      }

      const to = (request.accountId ?? "").trim();
      if (!E164_PATTERN.test(to)) {
        throw new Error(
          "SMS publish requires accountId to be an E.164 phone number (e.g. +14155551212).",
        );
      }

      const text = (request.text ?? "").trim();
      if (!text) {
        throw new Error("SMS publish requires text.");
      }
      if (text.length > MAX_SMS_LENGTH) {
        throw new Error(`SMS body exceeds ${MAX_SMS_LENGTH} characters.`);
      }

      const form = new URLSearchParams();
      form.set("To", to);
      form.set("From", options.fromNumber);
      form.set("Body", text);

      const auth = Buffer.from(
        `${options.accountSid}:${options.authToken}`,
      ).toString("base64");

      const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}/Messages.json`;
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      });

      const json = (await response.json().catch(() => ({}))) as TwilioMessageResponse;

      if (!response.ok || !json.sid) {
        const msg =
          json.error_message ?? json.message ?? `HTTP ${response.status}`;
        throw new Error(`Twilio send failed: ${msg}`);
      }

      return {
        ok: true,
        provider: "twilio",
        providerPostId: json.sid,
        status: "published",
      };
    },
  };
}
