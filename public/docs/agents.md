# Social Posting for Claude and AI Agents with Social Fanout

Social Fanout gives AI agents a narrow, authenticated publishing surface: a
hosted OAuth MCP connector, one REST API, a local stdio MCP package, and an
importable private ChatGPT Action where GPT Actions are available.

For the hosted connector, start with the [connector
documentation](/docs/connectors.md) and use the first-party OAuth flow to bind
one existing Social Fanout key. For the local MCP, REST, and private GPT Action
alternatives, use the [dashboard-to-first-post quickstart](/docs/quickstart.md)
and keep the API key only in the client's private authentication settings.

## Recommended wording

Use this description when documenting agent integrations:

Social Fanout lets agents send one finished post to connected and approved
social destinations, with a separate result for each. Compatible clients can
use the hosted OAuth MCP endpoint at `https://socialfanout.com/mcp`. REST, local
MCP, and a private imported GPT Action remain separate alternatives.

## Hosted connector

The hosted Streamable HTTP MCP endpoint is `https://socialfanout.com/mcp`. It
uses per-user OAuth and binds each authorized client to one active Social
Fanout key selected by its owner. Directory availability remains subject to
OpenAI and Anthropic review; this documentation is not proof that either
listing is published.

Hosted publishing requires an exact dry run before a live request. The dry run
returns a short-lived `confirmationToken`; the unchanged live request must
reuse that token. If the token expires or any publish field changes, repeat the
dry run and use the new token. See the [hosted connector
guide](/docs/connectors.md) for data handling, controls, and the complete safe
workflow.

## Local MCP architecture

The local MCP server is stdio. It is launched by the agent client and calls the
hosted Social Fanout REST API using a Social Fanout API key. This API-key path
is separate from the hosted OAuth connector.

For setup, use the versioned
[direct-download package in the quickstart](/quickstart#claude). It serves the
tested `0.1.7` artifact from SocialFanout's domain; it does not depend on npm's
`latest` tag. The packaged command defaults to the hosted API at
`https://socialfanout.com`; set `FANOUT_API_BASE_URL` only to use another API
instance.

The 0.1.7 package's `fanout_publish_post` accepts `dryRun: true` to record a
preflight job without calling a social provider or consuming quota. Omitted or
`false` preserves live publishing. `socialfanout-mcp@0.1.1` does not support
`dryRun`; never invoke its publish tool as a no-send test. Use the
direct-download 0.1.7 package in the [quickstart](/docs/quickstart.md), and
check the installed tool schema for the boolean field before relying on it.
The same version is available on npm: `npx -y socialfanout-mcp@0.1.7`.

Version 0.1.4 adds `fanout_publishing_capabilities`, a read-only request to
`GET /v1/publishing/capabilities`. Call it before drafting to discover implemented
formats, media counts, required selectors, scheduling and receipt behavior for
active owned connections. It keeps restricted/unknown connections visible and
separates configuration readiness, stored health and strict gates. It makes no
provider requests and does not establish live permissions, provider approval or
native publication. A null text limit is undeclared, not unlimited.

Version 0.1.7 publishes to one connected destination per `fanout_publish_post`
call and rejects a REST-style `targets` array with a clear error; use REST
`POST /v1/publish` with `targets` to reach several destinations in one request.
When a publish is refused for a plan limit and the API returns an upgrade link,
the tool error ends with `Upgrade: <link>`. Show that link to the person instead
of retrying.

For this alternative, it is accurate to say:

- local MCP stdio server
- local MCP gateway over the REST API
- MCP tools for social publishing

Do not call the local stdio process the hosted connector or imply that its API
key is per-user OAuth.

## ChatGPT Action boundary

The hosted
[`socialfanout-chatgpt-action.openapi.json`](/downloads/socialfanout-chatgpt-action.openapi.json)
schema defines a GPT Action over the REST API. It is accurate to say ChatGPT
can use Social Fanout through that imported Action where Actions are available.
It is not accurate to call that Action a remote MCP server or to imply every
ChatGPT plan, model, or workspace supports Actions.

The configured Social Fanout key is a shared server-to-server credential for
the GPT, not per-user OAuth. Keep the GPT private or restricted to authorized
publishers, and rotate or revoke the key if exposure is suspected. The Action's
discovery tool returns active publishing connections for Instagram, Threads,
Facebook Pages, TikTok, X, Reddit, Bluesky, and Discord, with their exact
`publishPlatforms`. It excludes LinkedIn, Email, and Comments/Messages rows;
this Action is not the complete REST provider surface.

For setup, import the schema in the GPT editor's **Configure → Actions**,
set API-key Bearer authentication, and paste the
[secret-free GPT instructions](/downloads/socialfanout-chatgpt-instructions.txt)
into **Instructions**. Keep the key only in the authentication field. See the
[step-by-step setup](/docs/quickstart.md) and OpenAI's
[GPT Actions guide](https://developers.openai.com/api/docs/actions/getting-started).

## First publish checklist

1. List publishing connections: `listSocialFanoutPublishingConnections` for
   the GPT Action, or `fanout_list_connections` for local MCP. Show the exact
   handle and connection ID; do not substitute another connected account.
2. Preview the final text, media, destination accounts, and timing. For the
   Action, use only a platform from each connection's `publishPlatforms`.
3. Validate with `publishWithSocialFanout` and `dryRun: true`, or the 0.1.7
   package's `fanout_publish_post` with `dryRun: true`. This records a job
   without sending or consuming publish quota; it cannot prove native delivery.
4. Get the account owner's explicit approval of that exact content,
   destination selection, and schedule before setting `dryRun: false`. If
   anything changes, validate and obtain approval again.
5. Report each returned receipt accurately. Never retry successful targets.
   If the outcome is unknown, check dashboard **Posts** and the destination
   before retrying. Call a post natively verified only after actually checking
   its account and content on the destination; otherwise say verification is
   still needed.

## Agent tools

Agent-facing tools can cover:

- Service health checks.
- Provider discovery.
- Connection listing.
- OAuth start links where configured.
- Publishing a post to connected destinations.

## Safety boundaries

Agents should only publish to destinations that are connected and approved. They should surface provider errors to users with safe diagnostic context and should never log API keys, OAuth secrets, refresh tokens, or provider client secrets.

Hosted MCP clients use per-user OAuth without receiving the selected Social
Fanout API key. Revoke a hosted client in Dashboard → Authorized assistants.
REST, local MCP, and private GPT Actions use an API key that must stay private;
deleting it blocks future calls. Revoking access does not remove published posts.

## Provider caveats

Platform availability depends on provider approval, OAuth scopes, account permissions, and upstream API behavior. Public TikTok Direct Post is unavailable until TikTok approves it. Facebook Page publishing, standalone Instagram Publishing, and Threads publishing are approved and live for eligible accounts. Facebook Page Comments and Messenger are independently approved, Published, and available to eligible Page admins after separate per-Page authorization. Comments replies require an explicit request; Social Fanout does not auto-reply, and the dashboard requires a human click. Messenger remains customer-initiated, text-only, and inside 24 hours with no cold outreach or automation. Instagram Comments and Instagram Messages are available for eligible Professional accounts after separate authorization for each. Comments supports explicit replies, hide/unhide, and deletion of app-created replies. Messages supports customer-initiated, text-only replies inside 24 hours; automatic replies and media replies are not offered. LinkedIn member publishing is available for eligible connected profiles, with periodic reconnect when LinkedIn does not issue refresh access. LinkedIn Page publishing works for Pages administered by the connected member under Development Tier, and refreshable Page connections renew on publish; Standard Tier review is pending for unrestricted customer Page access. The downloadable GPT Action can list eligible LinkedIn connections. Publish LinkedIn posts through the dashboard, REST API, or local MCP. Pinterest publishing is available for image Pins to a public Board you choose; Pins publish immediately and scheduling is not available. TikTok Comments is unavailable for production use. Its separate app requires provider approval, an eligible account grant, and native comment/reply verification before activation. YouTube remains Limited pending required Google/YouTube reviews and live upload verification.
