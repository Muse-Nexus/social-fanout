# socialfanout.com API Reference

socialfanout.com is a focused social publishing service for apps, automations,
and AI agents. It exposes a hosted REST API, a hosted OAuth MCP connector, a
local stdio MCP package over the API, and an importable private ChatGPT Action
where GPT Actions are available.

Base URL: `https://socialfanout.com`

## Authentication

Send one API key per request:

```http
x-api-key: spk_...
```

or:

```http
Authorization: Bearer spk_...
```

API keys are scoped to their own plan limits and are stored hashed at rest.

## ChatGPT Action

Import the hosted OpenAPI schema into a custom GPT where Actions are available:

```txt
https://socialfanout.com/downloads/socialfanout-chatgpt-action.openapi.json
```

Configure Bearer authentication with a customer-owned Social Fanout API key.
The Action can list only active publish-capable connection metadata and call
the same fan-out publish endpoint. Use `dryRun: true` until the user explicitly
approves a live or scheduled publish. The key is a shared server-to-server
credential for that GPT, so keep the GPT private or restricted to people
authorized to publish through the key; rotate or revoke it if exposure is
suspected. ChatGPT availability and workspace restrictions still apply; this
Action does not make the local stdio MCP server a hosted remote MCP endpoint.

## Health

```http
GET /health
GET /health/ready
```

Returns service liveness and sanitized runtime readiness for uptime checks.
`/health/ready` does not establish provider approval, ordinary-customer access,
or sellability. `/status` renders fresh checks for people and repeats those
scope boundaries. Security concerns can be reported through `/security` or the
machine-readable `/.well-known/security.txt` contact. `/changelog` lists dated
customer-visible releases without treating shipped code as provider access.

## Providers

```http
GET /v1/providers
```

Returns provider registry entries and capability metadata. Use registry data and connection status instead of assuming every destination is available.

LinkedIn member publishing is available for eligible connected profiles, with periodic
reconnect when LinkedIn does not issue refresh access. LinkedIn Page publishing
works for Pages administered by the connected member under Development Tier,
and refreshable Page connections renew on publish; Standard Tier review is
pending for unrestricted customer Page access. The downloadable GPT Action can list eligible LinkedIn connections. Publish LinkedIn posts through the dashboard, REST API, or local MCP.

Configured `linkedin` member publishing defaults to `readiness.status:
"production"` and `sellableToday: true` with this periodic reconnect lifecycle.
It does not promise automatic token renewal or certify an individual connection's
health. `linkedin-pages` remains `limited` and non-sellable while the broader
Page access gate is pending. Explicit readiness overrides and missing
configuration still restrict availability.

## Connections

```http
GET /v1/connections
GET /v1/publishing/connections
GET /v1/connections/health
GET /v1/connections/{connectionId}/health
GET /v1/connections/{provider}/start
GET /v1/connections/{connectionId}/targets
```

Connections represent authorized provider accounts for the API key or signed-in dashboard user. OAuth availability depends on provider configuration, review status, and account permissions.

`GET /v1/connections/health` reports, for each connection, whether its saved
login is still usable. `unauthorized` means the account owner needs to sign in
again. The `reason` field says why: `provider_rejected_login` (the network
stopped accepting the login, for example after a password change), or an
expired login (`token_expired`, `refresh_access_expired`,
`grant_reconnect_required`). Logins that expire are renewed automatically
before they lapse. Facebook, Instagram, and Threads logins are re-checked
several times a day, and X, YouTube, Reddit, Pinterest, TikTok, and LinkedIn
Page logins at least once a week. When a connection needs attention, the
account owner receives one email naming it. Some logins can't renew themselves,
for example LinkedIn profiles, which need a fresh sign-in every 60 days. A
week before such a login ends, health still reports `healthy`, but with
`reason: "reconnect_before_expiry"` and the deadline in `expiresAt`, and the
owner gets one reminder email.

`GET /v1/publishing/connections` is the safe discovery surface for publishing
agents. It returns active, configured connections for Instagram, Threads,
Facebook Pages, TikTok, X, Reddit, Bluesky, and Discord, with an exact
`publishPlatforms` array. It omits Comments/Messages rows, credential material,
and the owning API-key fingerprint. This is a filtered discovery surface, not
the complete provider list: LinkedIn and Email are not included. Use the
authenticated general connection route for integrations outside this subset.

The two connection-health routes resolve ownership from the authenticated API
key fingerprint, not from the raw request credential. They return safe status,
error, and reconnect guidance only; API keys and provider credentials are never
included.

The signed-in dashboard adds a safe `tokenLifecycle` object to LinkedIn account
rows. It includes access/refresh expiry timestamps, refreshability, and
reconnect-required/recommended flags, but never either token. A Page whose
access token is stale while refresh access remains live is shown as ready to
renew on publish rather than disconnected.

Meta and Instagram connections are OAuth-only; `POST /v1/connections` rejects
direct credential creation for those providers. OAuth start credentials must be
sent in an authenticated header or selected-key session, never in an `apiKey`
query parameter. OAuth start and callback responses are non-cacheable.

`GET /v1/connections/{provider}/start` requires a durable API key owned by a
SocialFanout account. Bootstrap and unowned keys return
`403 oauth_owned_key_required`. The response contains an opaque `state` and an
absolute first-party `authorizationUrl`. Open the URL, sign in as the key owner,
and confirm the displayed destination key before continuing to the provider.
API and MCP callers may start from another device; the callback is bound to the
browser in which the owner confirms the key. State contains no PKCE verifier.
The confirmation and browser-binding cookies are host-only, HttpOnly, Secure,
SameSite=Lax, and valid for at most ten minutes.

A valid callback consumes the transaction before token exchange, including a
provider denial. Missing or wrong browser cookies and wrong-provider callbacks
cannot consume it. Replayed or expired state returns `400 invalid_oauth_state`;
storage failures return `503 oauth_state_store_unavailable`. Start again after
these errors or a lost callback response. Browser completions notify the opener
and close; JSON callbacks require the same confirmed browser cookie. Clients
must not decode state or assume `authorizationUrl` points directly to a provider.

For an existing Pinterest connection, add
`?replaceConnectionId=<connection-id>` to its start URL. The authenticated key
must own that active Pinterest row. The private transaction and an atomic scoped update
preserve its ID and labels while replacing the complete credential bundle;
failure leaves no duplicate row. Other providers reject this parameter.
Its opaque `oauthAttemptId` is returned at start and echoed in browser
completion so delayed results cannot complete a different reconnect attempt.
Reconnect does not prove the native Pinterest identity: verify the live Board
owner before selecting a publish destination.

`GET /v1/connections/{connectionId}/targets` returns safe live publishing
destinations for providers that require one. Pinterest uses it to paginate the
authorized account's Boards, filtering to provider responses that explicitly
mark the Board `PUBLIC`, with `Cache-Control: no-store`; Board inventories are
not persisted. When Pinterest supplies it, the live target includes
`ownerUsername` so shared group Boards can be distinguished before publishing.
Pinterest publishing is immediate-only: each request must
carry a freshly selected Board id, and returned Pin ids are not retained in
jobs, history, idempotency bodies, or outbound webhooks.

`POST /v1/connections/{connectionId}/pinterest/pins/{pinId}/verify` is a
read-only, API-key-owned proof route for the one-time Pin id returned by an
immediate publish. It performs one provider GET, returns only safe Pin/Board
metadata comparisons, and marks the receipt `metadata_only`; a signed-out
native image/link match remains mandatory. A metadata mismatch returns `409`.

### Facebook Comments and Messenger

Facebook Comments and Facebook Messenger are available to eligible Page admins. Each Page needs its own separate authorization for each service.

Start Comments with
`GET /v1/connections/facebook_comments/start?useCase=comments`. It requests
exactly `pages_show_list`, `pages_read_engagement`,
`pages_read_user_content`, `pages_manage_metadata`, and
`pages_manage_engagement`, subscribes the selected Page to `feed`, receives
signed public comments, and sends a public reply only after an explicit action.

Start Messenger with
`GET /v1/connections/facebook_messages/start?useCase=messages`. It requests
exactly `pages_show_list`, `pages_read_engagement`,
`pages_manage_metadata`, and `pages_messaging`, subscribes the selected Page to
`messages`, receives signed customer-initiated messages, and sends explicit
text-only replies inside the standard 24-hour window. It exposes no cold
outreach, automatic reply, media reply, or Human Agent workflow. Neither grant
can be used for Page publishing or Instagram engagement.

### Standalone Instagram Comments

Instagram Publishing and Comments are separate Meta apps, provider namespaces,
connection rows, app-scoped identities, and tokens. Start Comments with:

```http
GET /v1/connections/instagram_comments/start?useCase=comments
```

That lane requests exactly `instagram_business_basic` and
`instagram_business_manage_comments`, subscribes only the `comments` field, and
requests no publishing, messaging, or insights permission. Meta controls the
Manage Comments consent wording and that permission family can authorize
moderation endpoints; Social Fanout implements receive/view/reply, absolute
hide/unhide confirmed by provider readback, and deletion of only its stored
app-created reply.
Publishing requires its own Instagram app and OAuth grant. Meta approved the
Comments app on 2026-09-08, with controlled native reply/moderation evidence
recorded. Each eligible Professional account must authorize the lane separately.
Every API key is independent: the same account can be connected on several of
your keys, and each key has its own sign-in and its own copy of every comment
and message.

Use the dedicated signed callback
`GET|POST /v1/webhooks/instagram-comments`, list normalized events with
`GET /v1/inbox?provider=instagram_comments`, send a public reply
only through `POST /v1/inbox/{eventId}/reply`, absolutely set visibility with
`POST /v1/inbox/{eventId}/visibility`, delete only the stored app-created reply
with `DELETE /v1/inbox/{eventId}/reply`, and locally dismiss with
`POST /v1/inbox/{eventId}/dismiss`. Inbox statuses are `new`, `replying`,
`replied`, and `dismissed`. A `replying` event is locked because provider
outcome may be unknown; do not retry it without native verification/support.
Historical Page-linked Meta/Instagram rows are read-only and never trigger a
provider action. Every native Instagram moderation write requires an
`Idempotency-Key` and uses only the dedicated Comments token. Ambiguous
create/delete outcomes remain locked; visibility confirms only matching
`hidden` readback. A confirmed action replayed after a later visibility change
or stored-reply deletion returns `409 moderation_action_superseded` with current
state and never repeats the provider write. Instagram DMs and arbitrary
inbound-comment deletion are not implemented.

`DELETE /v1/connections/{connectionId}` purges linked normalized engagement and
hard-deletes credentials. For a standalone comments grant it also requests
provider unsubscribe; local deletion still completes with a warning when
Instagram does not confirm that provider-side step. The provider-side
unsubscribe behavior is best-effort and still requires live verification; it
is not represented as guaranteed.

For Instagram Messages, disconnecting one key preserves another key's shared
account subscription. A failed or ambiguous subscription confirmation returns
`503 connection_finalize_failed` and retains the disconnecting connection and
its inbox for retry. Retry confirms the remaining key's subscription before
completing local deletion; the remaining key's connection and inbox stay intact.

Comments data deletion uses
`POST /v1/meta/instagram-comments/data-deletion`, verified only with the
Comments app secret. It deletes Comments records by connection id and preserves
a sibling Publishing connection, job, and post history even when both rows
share the same Professional account id.

## Publish

Publishing requires string `text`. A single TikTok destination accepts
`text: ""` in draft mode or with `tiktokMediaType: "photo"`. Other requests
and fanout require nonblank text. Supplied `pageId` values must be nonblank strings, and supplied
`publishMode` values must be exactly `direct` or `draft`. Invalid values return
`400 invalid_request` before any target dispatches, including the Meta shortcut.

Use `dryRun: true` to validate without calling a provider or consuming publish
quota. A validation job is not provider acceptance or native delivery.

### Request keys and recovery

If you send an `Idempotency-Key`, use a validation-only key for the dry run.
After the owner approves the exact content, accounts, and timing, set
`dryRun: false` and use a distinct key for that live attempt. Reusing the
validation key for a live request returns `409 idempotency_mode_conflict`
when that validation is cached; the conflicting request sends no post. Keep the live
key and body unchanged while checking its outcome.

Legacy `/v1/publish` uses a best-effort successful-response cache; it does not
serialize concurrent requests. Partial fanout and cache failures can repeat
successful targets. A failure or timeout does not prove that no post exists.
Inspect saved receipts and the native destination before submitting again;
never resend an entire partially successful batch.

The separate `strict-v1` contract is prerelease and default off. Its bounded
dispatch and request-key lookup are not guarantees of this legacy endpoint,
fanout, scheduling, or the current MCP/ChatGPT tools.

```http
POST /v1/publish
Content-Type: application/json
x-api-key: spk_...
```

Example request:

```json
{
  "accountId": "conn_...",
  "platform": "bluesky",
  "connectionId": "conn_...",
  "text": "socialfanout.com gives agents one API for connected social publishing.",
  "mediaUrls": []
}
```

The single-target shape above creates one publishing job and records the provider result. Destination failures include safe diagnostic context without exposing secrets.

### Current adapter media limits

These are Social Fanout’s implemented publishing paths, not the full feature
sets of the social platforms. Provider permissions and media validation still apply.

| Native adapter | Current request media |
| --- | --- |
| Facebook Pages | Text, up to 20 public image URLs in post order, or one video URL. The 20-image ceiling is a Social Fanout request limit. Pages and photos must meet Meta's requirements. |
| Standalone Instagram | One image or one video URL (video publishes as a Reel), or 2 to 20 URLs in one carousel, in the order sent. Images must be public HTTPS JPEGs. |
| Threads | Text, one image or video URL, or a carousel of 2 to 20 image/video URLs. |
| LinkedIn member or Page | Text, up to 20 public HTTPS image URLs in post order, or one public HTTPS MP4 URL (75 KB–500 MB). Videos cannot be mixed with other media. Requires the connected member or Page publishing grant. |
| TikTok | One video URL, or 1 to 35 JPEG or WebP image URLs as a photo post (first image is the cover, no video mixed in), for Direct Post or the draft-inbox flow. Photo posts need an explicit `privacyLevel` for Direct Post, like video. |
| Pinterest | One image URL or one MP4, M4V, or MOV video URL and an explicit public Board. Immediate-only. Optional `link` sets the Pin destination URL. |
| Bluesky | Text, up to ten public image URLs, or one public HTTPS MP4 URL up to 300 MB. Images may be up to 2 MB each. Galleries of five to ten use JPEG, PNG, GIF, or WebP. |

LinkedIn uploads a video for the selected member or Page and waits for
LinkedIn to report it ready before creating the post. Processing can take
several minutes. Keep the original receipt when the publish outcome is unclear.

Bluesky adds native clickable links for explicit `http://` and `https://`
URLs in the original text. It does not fetch link previews, resolve mentions,
or add an alt-text input.

A Pinterest Pin takes one image or video URL in `mediaUrls[0]`, a public Board id in
`pageId` (from `GET /v1/connections/{connectionId}/targets`), its title in
`subject` (truncated to 100 characters), and its description in `text`. The
optional `link` field sets the Pin's destination (click-through) URL. It must be
an absolute `http://` or `https://` URL of at most 2,048 characters;
otherwise the request is rejected with `400`. Send `link` on a
single-destination body or on a `targets[]` object, exactly like `subject`.
Only Pinterest uses it; other platforms ignore it, so put a URL in `text` for
them. The `strict-v1` contract and the MCP publish tool (`fanout_publish_post`)
accept `link` too, for Pinterest only.

Server-fetched media is limited to 512 MiB per file. Bluesky URL images have a
2,000,000-byte limit per file. Downloads have a five-minute total deadline and a
30-second socket inactivity timeout. Larger files fail instead of being
truncated. These are service transport limits, not the full native platform
limits. Download redirects and DNS answers must resolve to public addresses,
and the validated address is pinned to the connection.

Bluesky processes a standalone MP4 before publishing. Account video limits
still apply, and Bluesky-hosted accounts need a verified email. If a response
is inconclusive, check the original job and the native account before
attempting another post.

Threads carousels publish once all media containers are ready. If the publish
response is inconclusive, check the original post on Threads before retrying.

Ordinary Facebook Page photo sets upload each image unpublished and then create
one Page post. If the final result is unconfirmed, check the Page before
considering another post. The reviewed publish and first-comment routes keep
their separate one-media limits.

Extra media URLs are rejected rather than silently dropped. A generic dry run
checks authentication, routing, and plan access; it does not run the native
adapter’s media checks or prove a provider will accept the request.

For TikTok Direct Post, fetch the latest creator-info options and explicitly
select a supported `privacyLevel`. Missing or stale choices are rejected
before post initialization. Draft-inbox uploads are finished in TikTok.
Direct video captions are limited to 2,200 UTF-16 code units. Video drafts
transfer the video, and the creator sets its caption, privacy, and disclosures
in TikTok.

For TikTok photos, use the dashboard's Photos option for an ordered preview
and an explicit title and description. In a single-target request,
set `tiktokMediaType: "photo"` to identify even a single extensionless image
URL. The optional `subject` is the photo title (up to 90 UTF-16 code units)
and `text` is the description (up to 4,000). Set `text: ""` to omit the
description in explicit photo mode. Both fields are included when provided
with a photo draft. Comments, privacy, and disclosure still follow TikTok's
Direct Post controls. Photo URLs use the app's signed relay. TikTok requires
that relay's URL prefix to be verified in the developer portal.

### Fan out to many destinations in one call

To publish the same post to several destinations at once, send a `targets` array instead of a single `platform`/`accountId`. Each target is either a bare platform string (Social Fanout resolves the one connection that key holds for that platform) or an object that pins a specific `accountId`/`connectionId`. Up to 20 targets per call.

```json
{
  "text": "socialfanout.com gives agents one API for connected social publishing.",
  "mediaUrls": [],
  "targets": [
    "bluesky",
    "discord",
    { "platform": "twitter", "accountId": "conn_..." }
  ]
}
```

The response returns a per-target result plus a roll-up summary. Top-level `ok` is `true` only when every target returned `ok: true`. The `succeeded` count can include validation, scheduled work, or provider acceptance; it is not a count of independently verified live posts. Inspect each result’s `status`:

```json
{
  "ok": false,
  "results": [
    { "platform": "bluesky", "accountId": "conn_...", "ok": true, "jobId": "job_...", "status": "queued", "provider": "bluesky", "providerPostId": "at://..." },
    { "platform": "discord", "accountId": "conn_...", "ok": true, "jobId": "job_...", "status": "queued", "provider": "discord" },
    { "platform": "twitter", "accountId": "conn_...", "ok": false, "code": "connection_not_found", "error": "No active connection found for accountId \"conn_...\"." }
  ],
  "summary": { "requested": 3, "succeeded": 2, "failed": 1 }
}
```

Each target is checked against your plan independently. Each destination counts separately when its provider accepts the publish request. Dry runs, scheduling alone, and requests rejected before provider acceptance do not use your allowance. An accepted request still counts if delivery fails later; acceptance does not prove a post is live. Check unclear outcomes before retrying. Add `"dryRun": true` to validate routing and entitlements without posting.

## Jobs and post metrics

```http
GET /v1/jobs/{jobId}
GET /v1/posts/metrics?limit=50
```

Use the durable API key that created a job to inspect that one owned publishing
receipt. The job route does not expose the stored original request or API-key
id. Use the metrics route for a current, non-persisted engagement snapshot of
recent published posts owned by the authenticated key. There are no public
collection routes at `GET /v1/jobs` or `GET /v1/posts`.

## Postman

[Download or import the stable hosted Postman Collection v2.1
starter](/downloads/SocialFanout.postman_collection.json). It contains no API
key or provider credential. Its publish examples are dry runs: they validate
authentication, routing, and entitlements without calling a provider or
consuming publish quota. Keep API keys only in Postman's local variable value,
and review the target before intentionally changing `dryRun` to `false`.

## Billing

```http
POST /v1/billing/checkout
POST /v1/billing/provision
```

Production checkout requires a signed-in dashboard user and an owned Free `apiKeyId`. New checkout accepts Builder and Pro; Starter is supported only on existing subscriptions. Stripe metadata binds that exact key and user. The signed webhook upgrades the key even if the browser never returns; `/v1/billing/provision` is an authenticated, idempotent confirmation path and never mints another key from a completed session. Checkout return URLs come from server configuration rather than caller input.

Both paths verify the current Stripe subscription before the first grant. A paid receipt is retained separately from current access: a canceled subscription stays canceled, and unavailable current state leaves initial access unchanged until a retry succeeds. A key whose subscription was canceled keeps its connections, publishes at Free limits, and can be subscribed again without creating a new key. The provision response returns the persisted `billing.plan`, `billing.status`, and optional `billing.graceUntil`. Lifecycle events reconcile only the exact subscription/customer binding; old or one-off invoices cannot activate another subscription's keys. Payment grace ends seven days after the current invoice's due date (or creation date for automatic collection), and webhook retries do not restart it.

## Hosted connector and local MCP

The hosted Streamable HTTP MCP endpoint is
`https://socialfanout.com/mcp` and uses per-user OAuth. Public directory
availability remains subject to OpenAI and Anthropic review. See the [hosted
connector documentation](/docs/connectors.md).

The local stdio package remains a separate API-key option over the REST API.

Install the versioned package from socialfanout.com (Node.js 18 or newer);
the same version is available on npm as `socialfanout-mcp@0.1.7`. For Claude Code:

```bash
claude mcp add --env FANOUT_API_KEY=your-fanout-api-key --transport stdio socialfanout \
  -- npx -y --package=https://socialfanout.com/downloads/socialfanout-mcp-0.1.7.tgz socialfanout-mcp
```

Claude Desktop, Cursor and other local MCP clients: see the
[client setup instructions](/quickstart#claude).

The MCP server exposes agent-friendly tools for health, provider discovery, connections, OAuth start, and publishing.

## Provider Availability

Public integrations should say: socialfanout.com publishes to connected and approved destinations. Availability depends on provider approval, OAuth scopes, account permissions, and upstream provider health.

Public TikTok Direct Post is unavailable until TikTok approves it. Facebook Page publishing, standalone Instagram Publishing,
and Threads publishing are approved and live for eligible accounts. Meta has approved and Published the
dedicated Facebook Comments and Facebook Messenger apps. Both are available to
eligible Page admins after separate per-Page authorization. Comments replies
require an explicit request; Social Fanout does not auto-reply, and the
dashboard requires a human click. Messenger supports only explicit
text replies in customer-initiated conversations inside the standard 24-hour
window, with no cold outreach, automation, media replies, or Human Agent.
Instagram Comments and Instagram Messages are available for eligible Professional accounts after separate authorization for each. Comments supports explicit replies, hide/unhide, and deletion of app-created replies. Messages supports customer-initiated, text-only replies inside 24 hours; automatic replies and media replies are not offered.
TikTok Comments is unavailable for production use. Its separate app requires
provider approval, an eligible account grant, and native comment/reply
verification before activation. Pinterest publishing is available for image
Pins to a public Board you choose, with an optional title and destination link;
Pins publish immediately and scheduling is not available. YouTube remains Limited pending required Google/YouTube reviews and live upload verification.

## `GET /v1/publishing/capabilities`

Authenticated, read-only discovery of the implemented publishing contract for
**every active connection owned by the calling API key**. Unlike the existing
`/v1/publishing/connections` picker, this endpoint retains limited, unconfigured,
unknown and engagement-only connections and explains their restrictions. It
makes no provider requests, refreshes no credentials, and returns `Cache-Control:
no-store`. A storage failure returns sanitized `503
publishing_capabilities_unavailable`; an empty successful list means no active
connections for that key.

```bash
curl "$BASE_URL/v1/publishing/capabilities" -H "x-api-key: $API_KEY"
```

The response has `ok: true`, `contract: "publishing-capabilities-v1"`,
`scope: "active_owned_connections"`, `providerRequestsMade: false`, explanatory
`notes`, global `strict` configuration, and a `connections` array. Each entry is
an explicit safe projection:

| Field | Meaning |
| --- | --- |
| `connectionId`, `provider`, `handle`, optional `brandLabel`, `connectionVersion` | Owned connection identity and stored update version. No credentials, owner fingerprint or arbitrary brand metadata. |
| `configured` | Provider runtime configuration boolean, or `null` for an unregistered provider. It does not establish account permission. |
| `readiness` | Configuration-derived `status`, `label`, optional `note`, `basis: "configuration_metadata"`, `liveVerified: false`; `null` if unknown. This is not fresh provider approval. |
| `storedHealth` | Stored active status and `credentialState`: `unknown`, `expired`, `not_expired`, or `not_checked` when the store lacks an atomic owned credential snapshot. Expiry is metadata, not token validation; refresh may still be possible. |
| `publishing.status` | `implemented`, `not_supported` (for example an engagement-only connection), or `unknown`. |
| `publishing.platforms` | Provider-owned contracts described below. These describe code paths, not verified account destinations. |
| `strict` | Separate `supported` and `enabled` booleans plus audited `capability` or `null`. Supported requires both the descriptor and an implemented strict adapter; enabled also requires runtime configuration, durable storage, a stored API key, a configured provider and an atomic owned connection store. |
| `issues` | Stable explanatory `code` and safe `message` for unknown/unregistered/unconfigured/nonpublishing providers, restricted readiness, elapsed stored expiry or missing durable key context. |

Each platform contract contains `platform`, `formats` (each with `id` and
`media: { min, max }`), `mediaOverflow`, conditional `requiredFields`, `textLimit`,
`scheduling`, `receipt` and `limitations`. Formats describe **implemented adapter
paths**, not native platform feature catalogs. Format IDs are not a `mediaType`
request field. The existing publish API still requires nonempty `text`,
`accountId` and `platform`; use `connectionId` to select an owned social account.

Each destination enforces the limits in its publishing contract. Excess media
are rejected without truncating the submission. TikTok direct publishing, video or photo, requires
`privacyLevel` explicitly selected from fresh creator-info options; draft mode
sends the video or photos to the user's TikTok inbox to finish there.
Pinterest requires an explicitly selected Board `pageId` and does not support
scheduling. Email/SMS have separate recipient semantics and no attachments.

`textLimit: null` means **no locally enforced text limit is declared here**, not
unlimited text. Provider limits can still reject a request. `server_queue`
scheduling means future service execution, not provider-native scheduling.
Adapter-reported publication/acceptance does not independently verify native
visibility or delivery; TikTok's queued receipt is not publication, and legacy
Discord may return a placeholder ID. Read `receipt.notes` and the actual job
receipt. No capability, readiness or unexpired timestamp establishes provider
approval, current permission, quota, account availability or a successful post.

Global `strict` exposes `configurationEnabled`, `durableStoreConfigured` and
`enabled` (their conjunction). This is distinct from the per-connection strict
gates. Strict publishing remains immediate, single-connection and explicitly
enabled; this discovery endpoint does not enable it or alter existing
`/v1/publishing/connections` behavior.

Explicit Meta `pageId` values must match a Page on the current connection. An unmatched selector is rejected instead of falling back to another Page. Omitting `pageId` preserves legacy account/default/first-Page selection; clients should select explicitly.

MCP packages 0.1.4 and later expose this same read-only endpoint as
`fanout_publishing_capabilities`. Use the [versioned 0.1.7 package](/downloads/socialfanout-mcp-0.1.7.tgz)
with the [client setup instructions](/quickstart#claude). The same version is
available on npm: use `npx -y socialfanout-mcp@0.1.7`, or the versioned
`--package` command in the setup instructions.
