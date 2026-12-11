import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Router } from "express";
import type { Analytics } from "../lib/analytics.js";
import {
  normalizeAttribution,
  type Attribution,
} from "../lib/attribution.js";

export type MarketingRouterOptions = {
  contactStorePath?: string;
  klaviyoPrivateApiKey?: string;
  klaviyoListId?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  analytics?: Analytics;
};

type MarketingContact = {
  id: string;
  email: string;
  source: string;
  createdAt: string;
  planInterest?: string;
  attribution?: Attribution;
};

type KlaviyoDelivery = "not_configured" | "synced" | "failed";

const DEFAULT_CONTACT_STORE_PATH = "data/marketing-contacts.jsonl";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function createMarketingRouter(
  options: MarketingRouterOptions = {},
): Router {
  const router = Router();
  const contactStorePath =
    options.contactStorePath ?? DEFAULT_CONTACT_STORE_PATH;

  router.post("/v1/marketing/subscribe", async (request, response, next) => {
    try {
      const body = parseObjectBody(request.body);
      if (hasHoneypotValue(body.company)) {
        response.status(202).json({ ok: true, subscribed: true });
        return;
      }

      const email = normalizeEmail(body.email);
      if (!email) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "A valid email address is required.",
          },
        });
        return;
      }

      const planInterest = optionalString(
        body.planInterest ?? body.plan,
        32,
      );
      const attribution = normalizeAttribution(body.attribution);
      const contact: MarketingContact = {
        id: randomUUID(),
        email,
        source: optionalString(body.source, 80) ?? "homepage",
        createdAt: (options.now?.() ?? new Date()).toISOString(),
        ...(planInterest ? { planInterest } : {}),
        ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
      };

      await appendMarketingContact(contactStorePath, contact);
      // Durable copy of the lead beyond the local JSONL file (which is wiped on
      // ephemeral hosts): record it through the Supabase-backed analytics sink.
      options.analytics?.record({
        eventType: "launch_subscribe",
        userEmail: contact.email,
        properties: {
          source: contact.source,
          ...(contact.planInterest
            ? { planInterest: contact.planInterest }
            : {}),
          ...(contact.attribution
            ? { attribution: contact.attribution }
            : {}),
        },
        occurredAt: new Date(contact.createdAt),
      });
      let klaviyo: KlaviyoDelivery;
      try {
        klaviyo = await syncKlaviyo(contact, options);
      } catch {
        klaviyo = "failed";
      }

      response.status(202).json({
        ok: true,
        subscribed: true,
        delivery: {
          local: "captured",
          klaviyo,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

function parseObjectBody(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return undefined;
  if (!EMAIL_PATTERN.test(email)) return undefined;
  return email;
}

function optionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function hasHoneypotValue(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

async function appendMarketingContact(
  contactStorePath: string,
  contact: MarketingContact,
): Promise<void> {
  await mkdir(dirname(contactStorePath), { recursive: true });
  await appendFile(contactStorePath, `${JSON.stringify(contact)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

async function syncKlaviyo(
  contact: MarketingContact,
  options: MarketingRouterOptions,
): Promise<KlaviyoDelivery> {
  if (!options.klaviyoPrivateApiKey || !options.klaviyoListId) {
    return "not_configured";
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(
    "https://a.klaviyo.com/api/profile-subscription-bulk-create-jobs/",
    {
      method: "POST",
      headers: {
        Authorization: `Klaviyo-API-Key ${options.klaviyoPrivateApiKey}`,
        Accept: "application/vnd.api+json",
        "Content-Type": "application/vnd.api+json",
        revision: "2024-10-15",
      },
      body: JSON.stringify({
        data: {
          type: "profile-subscription-bulk-create-job",
          attributes: {
            custom_source: contact.source,
            profiles: {
              data: [
                {
                  type: "profile",
                  attributes: {
                    email: contact.email,
                    properties: {
                      signup_source: contact.source,
                      ...(contact.planInterest
                        ? { plan_interest: contact.planInterest }
                        : {}),
                      ...(contact.attribution
                        ? { attribution: contact.attribution }
                        : {}),
                    },
                  },
                },
              ],
            },
          },
          relationships: {
            list: {
              data: {
                type: "list",
                id: options.klaviyoListId,
              },
            },
          },
        },
      }),
    },
  );

  return response.ok ? "synced" : "failed";
}
