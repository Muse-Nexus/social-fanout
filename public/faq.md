# socialfanout.com FAQ

## What is socialfanout.com?

socialfanout.com is a hosted REST API and hosted OAuth MCP connector for social publishing across connected, approved social destinations. A local stdio MCP gateway remains available as an API-key alternative.

## Who is socialfanout.com for?

socialfanout.com is for developers, AI-agent builders, agencies, SaaS teams, internal tools, and automations that need programmable social publishing.

## Can AI agents use socialfanout.com?

Yes. Compatible clients can connect to the hosted Streamable HTTP endpoint at
`https://socialfanout.com/mcp` with per-user OAuth. Agents can also call the
REST API directly or run the local stdio MCP server with a Social Fanout API
key. A custom GPT can import the Social Fanout Action schema where GPT Actions
are available. Directory discovery remains subject to OpenAI and Anthropic
review.

## Can ChatGPT publish through socialfanout.com?

Yes. The hosted OAuth MCP endpoint is the submission target for the shared
ChatGPT/Codex directory, but directory availability remains subject to OpenAI
review. As a separate private-GPT alternative where GPT Actions are available, import
`https://socialfanout.com/downloads/socialfanout-chatgpt-action.openapi.json`
into a custom GPT and configure a customer-owned Social Fanout key as Bearer
authentication. The Action lists safe connection metadata and calls the hosted
REST API. That Action is not the hosted OAuth connector. ChatGPT plan, model,
workspace, and domain restrictions still apply.

The configured API key is a shared server-to-server credential for that GPT,
not per-user OAuth. Keep the GPT private or restrict it to people authorized to
publish through the key. Rotate or revoke the key if exposure is suspected.

## Does socialfanout.com run a hosted connector service?

Yes. The hosted Streamable HTTP endpoint is `https://socialfanout.com/mcp` and
uses per-user OAuth. The local stdio MCP package is still available as a
separate API-key option that runs on your machine. See the [connector
documentation](/docs/connectors.md).

## What can I publish with the API?

The API accepts post content and destination targets, then creates publishing jobs for connected destinations. Exact media and destination capabilities depend on the provider.

## Which platforms does socialfanout.com support?

The provider registry includes social destinations such as Bluesky, Discord, Facebook, Instagram, LinkedIn, Pinterest, Reddit, Threads, TikTok, X/Twitter, and YouTube. Actual production availability depends on provider approval, account permissions, OAuth scopes, and configuration.

## Can socialfanout.com publish to TikTok?

TikTok is approved and live for production publishing. Per-account availability still depends on the connected account's permissions and OAuth scopes.

## Can socialfanout.com publish to Facebook, Instagram, or Threads?

Facebook Page publishing is approved. Meta has approved and Published the dedicated Facebook Comments and Facebook Messenger apps. Both are available to eligible Page admins after separate per-Page authorization. Comments replies are sent only on an explicit request; Social Fanout never replies on its own, and the dashboard requires a human click. Messenger supports only explicit text replies in customer-initiated conversations inside the standard 24-hour window; it does not offer cold outreach, automation, media replies, or Human Agent. Instagram image/Reel publishing is approved for eligible Professional accounts through Business Login for Instagram. Threads text/image publishing is approved and live for eligible connected accounts. Instagram Comments and Instagram Messages are available for eligible Professional accounts after separate authorization for each. Comments supports explicit replies, hide/unhide, and deletion of app-created replies. Messages supports customer-initiated, text-only replies inside 24 hours; automatic replies and media replies are not offered.

## Can socialfanout.com publish to Pinterest?

Yes. Pinterest publishing is available with Standard API access. Each Pin needs one image and a public Board you choose, and can carry a title and a destination link. Social Fanout never creates or edits Boards. Connecting requires boards:read, boards:write, pins:read, and pins:write permissions. Pins publish immediately; scheduling is not available.

## Can socialfanout.com publish to LinkedIn Pages?

LinkedIn member publishing is available for eligible connected profiles, with periodic reconnect when LinkedIn does not issue refresh access. LinkedIn Page publishing works for Pages administered by the connected member under Development Tier, and refreshable Page connections renew on publish; Standard Tier review is pending for unrestricted customer Page access. LinkedIn uses the dashboard, REST API, or local MCP; the current ChatGPT Action excludes it.

## How does API authentication work?

API requests use an API key through `x-api-key` or `Authorization: Bearer`. Keys are stored hashed at rest and carry their own plan limits.

## How does pricing work?

Every account starts with a 7-day trial: full access with no card, covering every available publishing destination plus comments and messages where they are available (Facebook Pages and Instagram today), up to 300 destination publishes during the trial. When the trial ends, posting pauses until you pick a plan; your keys and connected accounts are kept and nothing is deleted. Builder is $5.99/month for every available publishing destination, 3,000 destination publishes a month, the dashboard, REST API, and MCP for AI agents. Pro is $7.99/month for everything in Builder plus comments, replies, and messages (Facebook Pages and Instagram today). Pro can also add one automatic first comment, up to 2,000 characters, to a post sent only to one Facebook Page, after you connect Facebook Comments for that Page. It works on a text post published right away, or on an uploaded JPEG or PNG image published right away or scheduled to go live within 3 days of upload. If the comment can't be sent, your post stays up. Scale is custom.

These plan-wide counters still apply to X. X additionally includes 100
text-only posts per API key per UTC month. X posts containing links use prepaid
Link Packs: 40 linked posts for $10. X allowance and Link Pack accounting are separate from plan limits. Check the job receipt and destination before retrying an unclear X result.

Connecting a provider does not count as a publish. If Facebook and Instagram both accept the same update, that counts as two publishes.

Start your 7-day trial: https://socialfanout.com/start

Each destination counts separately when its provider accepts the publish request. Dry runs, scheduling alone, and requests rejected before provider acceptance do not use your allowance. An accepted request still counts if delivery fails later; acceptance does not prove a post is live. Check unclear outcomes before retrying.

## Are limits per workspace or per API key?

Current launch limits are API-key scoped. First-class brand or workspace quotas are not the launch contract.

## Does a paid checkout key show up in the dashboard?

Yes. Checkout upgrades the exact customer-owned key selected before payment, so the key you used during the trial keeps its connections. The signed Stripe webhook and return page use the same idempotent fulfillment path, so a browser close or replay cannot mint another key.

## Do dashboard-created keys inherit paid access?

When the dashboard has a selected paid key, newly created dashboard keys inherit that paid billing metadata. Otherwise dashboard-created keys start without a paid plan.

## Does socialfanout.com store provider credentials?

socialfanout.com stores connection records needed to operate connected accounts. Secrets and API keys are treated as sensitive server-side values.

## What makes socialfanout.com different from Buffer, Hootsuite, or Sprout?

Those products are calendar-first social media tools. socialfanout.com is API-first infrastructure for builders who need programmable publishing.

## What makes socialfanout.com different from Zapier, Make, or n8n?

Automation tools orchestrate many kinds of workflows. socialfanout.com specializes in social publishing through one API plus hosted OAuth and local MCP options.

## Is socialfanout.com ready for production use?

The REST API, API-key billing, dashboard, hosted OAuth MCP endpoint, and local MCP gateway are the product surfaces. Public connector-directory availability is separate and still requires provider review. Individual social-provider availability also depends on approval, account permissions, and live provider health.

## Where should developers start?

Start with the [hosted connector guide](/docs/connectors.md) for per-user OAuth, or start with an API key, connect destinations in the dashboard, and call `POST /v1/publish`. AI-agent users can also run the local MCP package with that API key.
