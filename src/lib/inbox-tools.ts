// Read-only "help desk" tools the AI inbox can call while drafting a reply.
//
// SAFETY: these expose only PUBLIC product information — pricing, supported
// platforms, API basics, account-connection (OAuth) setup, and rate limits.
// They never read or return per-customer data, because an inbound email's
// sender is authenticated only by the (spoofable) From address. Account-specific
// questions stay escalated to a human (see the inbox system prompt guardrail).

import type { AnthropicToolDefinition } from "./anthropic.js";
import { BRAND } from "./brand.js";
import { PUBLIC_PLAN_SUMMARY } from "./public-plan-copy.js";

type HelpTopic = {
  id: string;
  title: string;
  keywords: string[];
  url: string;
  body: string;
};

const HELP_TOPICS: HelpTopic[] = [
  {
    id: "pricing",
    title: "Plans & pricing",
    keywords: [
      "price",
      "pricing",
      "cost",
      "plan",
      "plans",
      "free",
      "starter",
      "builder",
      "pro",
      "scale",
      "upgrade",
      "billing",
      "tier",
    ],
    url: `${BRAND.url}/#pricing`,
    body: PUBLIC_PLAN_SUMMARY,
  },
  {
    id: "platforms",
    title: "Supported platforms",
    keywords: [
      "platform",
      "platforms",
      "support",
      "supported",
      "twitter",
      "x",
      "linkedin",
      "facebook",
      "instagram",
      "threads",
      "bluesky",
      "tiktok",
      "youtube",
      "pinterest",
      "reddit",
      "discord",
      "email",
      "sms",
      "channel",
    ],
    url: BRAND.docsUrl,
    body: `${BRAND.name} supports eligible accounts on X/Twitter, LinkedIn, Facebook Pages, Instagram, Threads, Bluesky, TikTok, Pinterest, Reddit, and Discord. YouTube remains limited. Email publishing is unavailable on Social Fanout. Check the live provider registry because provider approval, account permissions, and live status determine which destinations an account can use. One request can target eligible connected destinations and returns one result per target. ${PUBLIC_PLAN_SUMMARY}`,
  },
  {
    id: "api",
    title: "API & publishing",
    keywords: [
      "api",
      "publish",
      "post",
      "http",
      "endpoint",
      "integrate",
      "integration",
      "developer",
      "docs",
      "documentation",
      "schedule",
      "scheduled",
      "draft",
    ],
    url: BRAND.docsUrl,
    body: `Publish with a single authenticated POST to the ${BRAND.name} API: provide the connected accountId, the platform, and your text (plus optional media). Posts can publish immediately, be scheduled, or saved as drafts. Full reference: ${BRAND.docsUrl}.`,
  },
  {
    id: "connections",
    title: "Connecting accounts (OAuth)",
    keywords: [
      "connect",
      "connection",
      "oauth",
      "authorize",
      "link",
      "account",
      "reconnect",
      "token",
      "disconnect",
      "permissions",
      "scopes",
    ],
    url: BRAND.docsUrl,
    body: `Connect a social account by completing its OAuth flow from your ${BRAND.name} dashboard; ${BRAND.name} stores the connection and you reference it by accountId when publishing. If posting fails with an auth error, reconnect the account to refresh its token.`,
  },
  {
    id: "rate-limits",
    title: "Rate limits & quotas",
    keywords: [
      "rate",
      "limit",
      "limits",
      "quota",
      "quotas",
      "throttle",
      "429",
      "monthly",
      "publishes",
      "usage",
      "cap",
    ],
    url: BRAND.docsUrl,
    body: `${PUBLIC_PLAN_SUMMARY} Beyond plan quotas, the API applies per-IP request rate limiting. On HTTP 429, follow the returned error and Retry-After guidance; never blindly resend an unconfirmed publish.`,
  },
];

// Tiny keyword scorer — exact keyword hits weigh more than substring hits.
export function searchHelp(query: string, limit = 2): HelpTopic[] {
  const terms = query.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  if (terms.length === 0) return [];
  return HELP_TOPICS.map((topic) => {
    const haystack =
      `${topic.title} ${topic.keywords.join(" ")} ${topic.body}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (topic.keywords.includes(term)) score += 3;
      else if (haystack.includes(term)) score += 1;
    }
    return { topic, score };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.topic);
}

export function createInboxTools(): AnthropicToolDefinition[] {
  return [
    {
      name: "lookup_help",
      description: `Search ${BRAND.name} product help for PUBLIC facts: pricing/plans, which social platforms are supported, API/publishing basics, account-connection (OAuth) setup, and rate limits/quotas. Call this whenever the sender asks a factual 'how does ${BRAND.name} work / what does X cost / is Y supported / where are the docs' question, and prefer it over answering from memory so numbers and links are accurate. It contains NO customer account data — it cannot tell you any specific customer's plan, usage, or connected accounts.`,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "The sender's question or keywords, e.g. 'how much is the Pro plan' or 'does it support bluesky'.",
          },
        },
        required: ["query"],
      },
      run: (input) => {
        const query = typeof input.query === "string" ? input.query : "";
        const hits = searchHelp(query);
        if (hits.length === 0) {
          return `No specific help topic matched. General docs: ${BRAND.docsUrl} — Pricing: ${BRAND.url}/#pricing`;
        }
        return hits
          .map((topic) => `## ${topic.title}\n${topic.body}\nLink: ${topic.url}`)
          .join("\n\n");
      },
    },
  ];
}
