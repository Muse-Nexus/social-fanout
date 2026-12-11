# Social Publishing API for Apps and AI Agents

Canonical page: https://socialfanout.com/social-publishing-api

## Looking to wire up social? Start with one publishing API.

Social Fanout gives apps and AI agents one API key, one publishing contract,
and one result per eligible connected destination. It handles connection setup,
supported token refresh, provider-aware media paths, durable jobs, and recorded
outcomes.

Start your 7-day trial: https://socialfanout.com/start?ref=developer-api&utm_source=organic&utm_medium=seo&utm_campaign=social_publishing_api

## The solved problem

One publishing API for provider-specific work.

- Launch provider authorization through one connection layer.
- Fan out to as many as 20 connected targets in one API call.
- Keep each target's success or failure explicit.
- Inspect durable jobs, posts, logs, and provider receipts.
- Give AI agents a narrow local MCP tool surface instead of provider secrets.
- Import a narrow ChatGPT Action over the same REST API where GPT Actions are
  available.
- Build your own calendar or workflow over the API, or use the optional
  dashboard agenda and Post Flight Deck.

## REST quickstart

After creating an API key and connecting Bluesky and X:

```bash
curl https://socialfanout.com/v1/publish \
  -H "x-api-key: $SOCIAL_FANOUT_KEY" \
  -H "content-type: application/json" \
  -H "idempotency-key: launch-check-001" \
  -d '{
    "text": "Shipping today.",
    "targets": ["bluesky", "twitter"],
    "dryRun": true
  }'
```

This key is only for validation. After the owner approves the exact content
and accounts, set `dryRun: false` and use a distinct key for that live attempt.
Never reuse the validation key to publish: a cached mode change is rejected
with `409 idempotency_mode_conflict`.
Keep the live key and body unchanged while checking its outcome.

Legacy idempotency is a best-effort successful-response cache. It does not
serialize concurrent requests; cache failures and partial-fanout retries can
duplicate posts. An unclear outcome needs receipt and native-destination
inspection before any further publish.

Recognized ordinary Facebook video commands with a supplied stable `Idempotency-Key` use retained durable job admission instead of that cache. Same-command recovery does not resend any target; pending, scheduled, and canceled outcomes stay separate from failures. This requires the same ordinary protocol/mode, current implementation, durable Supabase runtime, and retained rows. Headerless requests, old clients, physical row erasure, and concurrent cross-family misuse do not gain this guarantee. See the API video contract for these boundaries.

Bare target names resolve through stored connections. Target objects can pin
an account, Page, Board, subreddit, or provider-specific setting.

The multi-target response includes:

- `results`: one target result with platform, account, success or failure,
  job id, and provider receipt fields where available.
- `summary.requested`
- `summary.succeeded`
- `summary.failed`: targets reported unsuccessful (not proof that no native write occurred), excluding the unconfirmed Facebook video outcomes below.
- `summary.scheduled` and `summary.canceled` (optional on protected-command recovery): retained non-failure outcomes; recovery does not resume or resend them.
- `summary.pending` (optional): Facebook video targets whose native outcome is unconfirmed. The overall `ok` stays false; retain each job and inspect the native Page instead of automatically resending.
- `ok`: true only when every target succeeds.

`summary.succeeded` counts successful request results, including validation,
scheduling, or provider acceptance. It is not a count of independently verified
live posts. Read each result’s `status`, then inspect the native post when available.

## Hosted connector and local MCP gateway

Social Fanout's hosted Streamable HTTP MCP endpoint is
`https://socialfanout.com/mcp` and uses per-user OAuth. Public directory
availability remains subject to OpenAI and Anthropic review. The local stdio
MCP package remains a separate API-key alternative that your agent client
launches on your machine. Agent-facing tools include:

- `fanout_health`
- `fanout_list_providers`
- `fanout_list_connections`
- `fanout_list_posts`
- `fanout_get_job`
- `fanout_cancel_job`
- `fanout_start_oauth`
- `fanout_publish_post`

Hosted connector: https://socialfanout.com/connectors

Alternative agent setup: https://socialfanout.com/agents

## ChatGPT Action

Where GPT Actions are available, import:

https://socialfanout.com/downloads/socialfanout-chatgpt-action.openapi.json

Configure a customer-owned Social Fanout key as Bearer authentication. The
Action lists safe connection metadata and calls the same publish endpoint. It
requires an explicit `dryRun` value and marks publishing consequential. This is
an Action over REST; the MCP server is a separate tool that your agent client
runs locally. ChatGPT plan, model, workspace, and domain restrictions still apply.

## Publishing V1 availability

Publishing is reported separately from comments, replies, and messages.

| Destination | Publishing status | Current boundary |
| --- | --- | --- |
| X | Available | 100 text-only X posts per API key monthly; link-bearing posts use prepaid Link Packs. |
| LinkedIn members | Available | LinkedIn member publishing is available for eligible connected profiles, with periodic reconnect when LinkedIn does not issue refresh access. |
| LinkedIn Pages | Administered Pages | LinkedIn Page publishing works for Pages administered by the connected member under Development Tier, and refreshable Page connections renew on publish; Standard Tier review is pending for unrestricted customer Page access. LinkedIn uses the dashboard, REST API, or local MCP; the current ChatGPT Action excludes it. |
| TikTok | Available | Content Posting is approved; comments are a separate review lane. |
| Facebook Pages | Available | Page publishing is approved; comments and messages are separate scopes. |
| Bluesky | Available | Native publishing through a connected account. |
| Reddit | Available | Bounded by the authorized account and target community. |
| Discord | Available | Publishing through a configured, authorized destination. |
| Email | Unavailable | Email publishing is unavailable on Social Fanout. |
| Instagram | Available | Standalone image/Reel publishing is approved for eligible Professional accounts through Business Login for Instagram. |
| Threads | Available | Text and image publishing is approved for eligible connected accounts. |
| Pinterest | Available | Image Pins to a public Board you choose, with an optional title and destination link. Publishing is immediate-only; scheduling is not available. |
| YouTube | Limited | Required Google/YouTube reviews and publishing verification remain pending. |

Availability depends on provider approval, requested scopes, account
permissions, and upstream API health. Pending destinations do not enter the
live publishing lane until provider approval and production verification.

## Pricing

Each destination counts separately when its provider accepts the publish request. Dry runs, scheduling alone, and requests rejected before provider acceptance do not use your allowance. An accepted request still counts if delivery fails later; acceptance does not prove a post is live. Check unclear outcomes before retrying.

### 7-day trial

- Full access for 7 days with no card.
- Every available publishing destination, plus comments and messages where
  they are available (Facebook Pages and Instagram today).
- Up to 300 destination publishes during the trial.
- When the trial ends, posting pauses until you pick a plan. Your keys and
  connected accounts are kept; nothing is deleted.

Start your 7-day trial:
https://socialfanout.com/start?ref=developer-api&utm_source=organic&utm_medium=seo&utm_campaign=social_publishing_api

### Builder

- $5.99 per month.
- 3,000 destination publishes a month.
- Every available publishing destination.
- Dashboard, REST API, plus hosted OAuth and local MCP options.
- Pending destinations unlock only after provider approval and production
  verification.
- X posts containing links use prepaid Link Packs: 40 linked posts for $10.

Builder:
https://socialfanout.com/signup?plan=builder&ref=developer-api&utm_source=organic&utm_medium=seo&utm_campaign=social_publishing_api

### Pro

- $7.99 per month.
- Everything in Builder.
- Comments and replies, plus messages (Facebook Pages and Instagram today).

Pro:
https://socialfanout.com/signup?plan=pro&ref=developer-api&utm_source=organic&utm_medium=seo&utm_campaign=social_publishing_api

## References

- API reference: https://socialfanout.com/docs/api.md
- Quickstart: https://socialfanout.com/docs/quickstart.md
- Agent guide: https://socialfanout.com/docs/agents.md
- FAQ: https://socialfanout.com/faq
- Privacy: https://socialfanout.com/privacy
- Terms: https://socialfanout.com/terms

Facebook video upload acceptance returns `queued` with its original native receipt, not confirmed publication. A missing trustworthy response returns `action_required` / `publish_outcome_pending` without an invented receipt. There is no automatic Meta terminal observer on this path. Legacy video replay is held (`facebook_video_replay_held`); unknown and already accepted jobs cannot be safely replayed. See [API behavior](https://socialfanout.com/docs/api.md) for persistence-failure and retry limitations.
