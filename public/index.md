# Social Fanout

Approve one post. Publish to the accounts you choose.

Use your AI tools or the Social Fanout dashboard. [Start free](/dashboard/setup) or [see the API and MCP quickstart](/quickstart).

Social publishing for AI agents and apps: send text, images and video to
supported connected accounts using MCP or the REST API. See the
[Claude and AI agent publishing guide](/agents) for setup paths and controls.

Post from Claude, Codex, ChatGPT Actions, OpenClaw, Hermes, your own agent, app, or the
dashboard. Choose one currently available connected account—or all of them.

Canonical HTML: https://socialfanout.com/

Developer landing page: https://socialfanout.com/social-publishing-api

## A welcome from Mark

Watch [Mark’s 37-second introduction](https://socialfanout.com/assets/social-fanout-welcome.mp4?v=ef9f33a0e14d) to Social Fanout, with [English captions](https://socialfanout.com/assets/social-fanout-welcome.en.vtt). The homepage player has playback controls and does not autoplay.

## The job Social Fanout does

Social Fanout handles the publishing last mile: it gets finished content onto
currently available mainstream networks without turning into another content
factory or giant workbench. REST, local MCP, an importable ChatGPT Action,
server-side provider credentials, and durable receipts support that outcome.

Each chosen destination reports separately. If an outcome is unclear, inspect
the saved receipt and native destination before retrying. Never resend a whole
batch after partial failure or repeat a successful target.

Muse Nexus built Social Fanout as focused publishing infrastructure for the
products and brands it builds in Hawai‘i.

## Currently available destinations

Social publishing is available for eligible connected accounts on Instagram,
Threads, Facebook Pages, LinkedIn member profiles, X, Pinterest, Reddit, Bluesky,
and Discord. Public TikTok Direct Post is unavailable until TikTok approves it. Email publishing is unavailable on Social Fanout. Provider approval, OAuth
scopes, account permissions, configuration, and upstream health still apply.
LinkedIn member publishing is available with periodic reconnect unless LinkedIn issues
refresh access; administered Page connections work under Development Tier while
Standard Tier review remains pending for unrestricted customer Page access. LinkedIn uses the dashboard, REST API, or local MCP; the current ChatGPT Action excludes it.
Pinterest publishing is available: each Pin needs one image and a public Board you choose,
and can carry a title and a destination link. Pins publish immediately; scheduling is not available. YouTube remains Limited until Google/YouTube review and SocialFanout live upload verification finish. Comments and replies on TikTok require TikTok approval before SocialFanout can verify them on eligible accounts.

## What Social Fanout includes

- REST API for providers, connections, publishing jobs, and post records.
- Local stdio MCP server over the hosted REST API.
- Hosted Streamable HTTP MCP at `https://socialfanout.com/mcp` with per-user
  OAuth; directory availability remains subject to OpenAI and Anthropic review.
- Local stdio MCP and an importable private ChatGPT Action remain API-key
  alternatives where their respective client features are available.
- API-key billing and monthly publish limits.
- Optional first-party dashboard for API keys, connections, jobs, post receipts,
  logs, billing visibility, local-time scheduling, a seven-day agenda, safe
  cancellation, and the Post Flight Deck receipt timeline.
- Provider registry with capability metadata.

## Use ours or build yours

The scheduler is a reference client, not the core contract. Customers can use
Social Fanout's lightweight agenda and Post Flight Deck for schedule review,
destination health, durable receipts, safe recovery, and browser-local
templates. Jobs scheduled in the dashboard or with `scheduledAt` retain their
state trail; an unclaimed scheduled job can be canceled without deleting its
receipt. Developers and agents can build their own calendar or workflow over
the same REST API and MCP tools. The product stays API-first either way.

## Pricing

Start your free 7-day trial: https://socialfanout.com/dashboard/setup

See all twelve networks in Publishing setup before signing in. Choose Connect
on an available network to open the free-trial sign-in overlay—no card required.
After signing in, choose your publishing key and authorize eligible accounts.
Each card shows current availability; visibility is not unrestricted access.

- 7-day trial: full access with no card. Every available publishing destination, plus comments and messages where they are available (Facebook Pages and Instagram today), up to 300 destination publishes during the trial. When the trial ends, posting pauses until you pick a plan; your keys and connected accounts are kept and nothing is deleted.
- Builder: $5.99/month. Every available publishing destination, 3,000 destination publishes a month, the dashboard, REST API, and MCP for AI agents. Pending publishing destinations open only after provider approval and production verification.
- Pro: $7.99/month. Everything in Builder, plus comments and replies, plus messages (Facebook Pages and Instagram today). Pro can also add one automatic first comment, up to 2,000 characters, to a post sent only to one Facebook Page: a text post published right away, or an uploaded JPEG or PNG image published right away or scheduled to go live within 3 days of upload. Connect Facebook Comments for that Page first; it is separate from publishing. The comment is sent once, only after Facebook confirms your post is live; for a scheduled image, that happens after it goes live at its scheduled time. If it can't be sent, your post stays up; if we can't tell whether it went through, it shows as unknown and is never resent. Scheduled text posts, video posts, posts to several destinations at once, and other networks are not supported yet.
- Scale: custom volume and commercial terms.

Connections are available for setup before publishing.

Each destination counts separately when its provider accepts the publish request. Dry runs, scheduling alone, and requests rejected before provider acceptance do not use your allowance. An accepted request still counts if delivery fails later; acceptance does not prove a post is live. Check unclear outcomes before retrying.

Plan-wide counters still apply to X. X also includes 100 text-only posts per
API key per UTC month. X posts containing links use prepaid Link Packs: 40
linked posts for $10. X allowance and Link Pack accounting are separate from plan limits. Check the job receipt and destination before retrying an unclear X result.

## Provider availability

The capability matrix distinguishes **Available** (working for eligible connected
accounts), **Limited** (named restrictions), **Waiting on TikTok** (provider
approval pending), **Not integrated** (we have not implemented this feature),
and **No public API** (the network's current public API does not provide it).
Email post comments are **Not applicable**. Pinterest comment management and
messages, and YouTube direct messages, have no current public API surface;
YouTube comments are not integrated.

**Connect to use:** authorize each destination through its supported setup;
comments and messages may need separate authorization. **Connection maintenance:**
LinkedIn member connections normally need reconnecting about every 60 days when
LinkedIn does not issue refresh access. Member publishing is available for
eligible connected profiles.

Social Fanout publishes through connected and approved destinations. Publishing is reported separately from comments and messages. Facebook Page publishing, standalone Instagram Publishing, and Threads text/image publishing are approved. Instagram is available to eligible Professional accounts through Business Login; Threads is available to eligible connected accounts with the required scopes. Meta has approved and Published the dedicated Facebook Comments and Facebook Messenger apps. Both are available to eligible Page admins after separate per-Page authorization. Facebook Comments replies are sent only on an explicit request; Social Fanout never replies on its own, and the dashboard requires a human click. Facebook Messenger supports only explicit text replies in customer-initiated conversations inside the standard 24-hour window; it does not offer cold outreach, automation, media replies, or Human Agent. Instagram Comments and Instagram Messages are available for eligible Professional accounts after separate authorization for each. Comments supports explicit replies, hide/unhide, and deletion of app-created replies. Messages supports customer-initiated, text-only replies inside 24 hours; automatic replies and media replies are not offered. Comments and replies on TikTok require TikTok approval before SocialFanout can verify them on eligible accounts. Pinterest publishing is available for image Pins to a public Board you choose, with an optional title and destination link. Pins publish immediately; scheduling is not available. YouTube remains Limited until Google/YouTube review and SocialFanout live upload verification finish.

## Developer links

- Social publishing API: https://socialfanout.com/social-publishing-api
- FAQ: https://socialfanout.com/faq
- API notes: https://socialfanout.com/docs/api.md
- Quickstart: https://socialfanout.com/docs/quickstart.md
- Agent guide: https://socialfanout.com/docs/agents.md
- Postman starter: https://socialfanout.com/downloads/SocialFanout.postman_collection.json
- ChatGPT Action schema: https://socialfanout.com/downloads/socialfanout-chatgpt-action.openapi.json
- Live runtime status: https://socialfanout.com/status
- Security and vulnerability reporting: https://socialfanout.com/security
- Product changelog: https://socialfanout.com/changelog
- Privacy: https://socialfanout.com/privacy
- Terms: https://socialfanout.com/terms
- Support: mailto:hello@socialfanout.com
- SaaSHub product listing: https://www.saashub.com/social-fanout
- AI summary: https://socialfanout.com/llms.txt

## Compare publishing tools

- [All comparisons](https://socialfanout.com/compare)
- [Social Fanout vs Postiz](https://socialfanout.com/social-fanout-vs-postiz)
- [Social Fanout vs Ayrshare](https://socialfanout.com/social-fanout-vs-ayrshare)
- [Social Fanout vs Buffer](https://socialfanout.com/social-fanout-vs-buffer)
- [Social Fanout vs Hootsuite](https://socialfanout.com/social-fanout-vs-hootsuite)
- [Social Fanout vs Blotato](https://socialfanout.com/social-fanout-vs-blotato)
