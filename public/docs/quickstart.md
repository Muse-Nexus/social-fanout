# Social Fanout Quickstart

[Open the browser-friendly guide](https://socialfanout.com/quickstart).

Connect an account, validate a post without sending it, then publish when you
are ready. Start in the dashboard to set up your publishing key and connections.
Then authorize a [hosted OAuth connector](/docs/connectors.md), or use the API-key
paths for private GPT Actions, local MCP, and REST.

## 1. Start your trial and sign in

Choose [Start your 7-day trial](/start). You create your account when you
connect your first destination, or [sign in](/login) if you already have one.
Complete any email verification your sign-in screen requests.

Your first key starts a 7-day trial with full access and no card: every
available publishing destination, plus comments and messages where they are
available (Facebook Pages and Instagram today), up to **300 destination publishes during the
trial**. When it ends, posting pauses until you pick **Builder ($5.99/month)
or Pro ($7.99/month)**. Your key and connected accounts are kept.

## 2. Keep your key and connections together

Open **Publishing setup** in the [dashboard](/dashboard). A new account's first
key is created and selected automatically. Use **Copy key** to save it in
your password manager before choosing **I saved it**; it is shown only until
you dismiss or reload. Never paste the key into chat.

The **Publishing key** dropdown identifies the selected key and its connection
count. Connections belong to that key: changing the dropdown changes the
accounts, plan usage, and receipts you see. You do not need another key to
connect another destination.

## 3. Connect destinations

Under **Connect destinations for** your selected key, choose an available
destination and complete its provider login and permission screens. Check the
handle under **Connected accounts for** that same key when you return. A
connection on a different key will not appear here.

For the guided first post, choose a text-first destination such as Threads,
Bluesky, a Facebook Page, X, or Discord. Instagram and other media-specific
flows use **Quick publish** instead. Comments and messages need their own
separate grants; a publishing connection does not grant inbox access.

Provider availability depends on approval, scopes, and account permissions.

LinkedIn member publishing is available for eligible connected profiles, with periodic
reconnect when LinkedIn does not issue refresh access. LinkedIn Page publishing
works for Pages administered by the connected member under Development Tier,
and refreshable Page connections renew on publish; Standard Tier review is
pending for unrestricted customer Page access. The downloadable GPT Action can list eligible LinkedIn connections. Publish LinkedIn posts through the dashboard, REST API, or local MCP.

## 4. Validate privately, then approve the real post

In **Publishing → Guided first publish**, choose **Open the private validator**.
Select one connected account, write a short link-free post, and choose
**Validate privately**. This checks API authentication, routing, and plan
access without sending to a social provider or consuming publish quota. It
records a dry-run job; it is not proof of provider acceptance or native delivery.

Review the exact account and text. Only when the account owner approves the
real post, choose **Publish to 1 destination** and confirm the public publish.
Changing the text or destinations requires validation again.

Inspect each result in **Posts**, then open the native post link when one is
available. Verify the account and content on the destination itself. A queued,
scheduled, or provider-accepted receipt is not verified native delivery. If a
result is unclear, check Posts before retrying; never resend to targets that
already succeeded.

## Use the hosted OAuth connector

After dashboard setup, add `https://socialfanout.com/mcp` as a custom connector
in a compatible MCP client and sign in to Social Fanout. Select one active key
you own and approve the named OAuth client. The client is limited to that key's
connected accounts and plan. It does not receive your API key or social-platform
credentials.

Follow the [hosted connector guide](/docs/connectors.md) for the exact dry run,
confirmation token, and approval steps before publishing. Review or revoke
access in **Dashboard → Authorized assistants**.

OpenAI and Anthropic control their directories; listing availability remains
subject to their review.

## 5. Use ChatGPT with a private GPT Action

This section covers the legacy/private **custom GPT with Actions** path, not an
ordinary ChatGPT chat. Actions must be available in your ChatGPT account and
workspace. For the per-user OAuth MCP path intended for the shared
ChatGPT/Codex directory, use the [hosted connector guide](/docs/connectors.md);
directory availability remains subject to OpenAI review.

1. Open the GPT editor, create or edit a GPT, and open **Configure**.
2. Paste the [Social Fanout GPT instructions](/downloads/socialfanout-chatgpt-instructions.txt)
   into the GPT's **Instructions** field. They contain no credentials.
3. Under **Actions**, choose **Create new action → Import from URL** and import:

   ```txt
   https://socialfanout.com/downloads/socialfanout-chatgpt-action.openapi.json
   ```

4. Set **Authentication → API Key → Bearer**. Enter the saved key from
   **Publishing setup** in that authentication field, never in Instructions or
   chat. Keep this GPT private; anyone allowed to use it can act through that
   key.
5. In the Action editor, test **listSocialFanoutPublishingConnections**. Confirm
   the returned handle is the account connected to your selected key. If the
   list is empty, return to Publishing setup and check the key and connection.
6. In the GPT preview, ask: “List my connected publishing accounts. Help me
   validate a short post to one account. Do not publish it.” The GPT should
   show the selected account and call **publishWithSocialFanout** with
   `dryRun: true`.
7. Inspect that private result. Approve the exact final content, account, and
   timing only when ready for a real post; then inspect the receipt and native
   destination as in step 4. Testing discovery alone does not prove publishing.

The configured key is a server-to-server credential, not per-user OAuth. Keep
it private or restrict access to authorized publishers. Rotate or revoke an
exposed key in Social Fanout before using the Action again. OpenAI controls
Action availability and workspace restrictions; see the [official GPT Actions
setup guide](https://developers.openai.com/api/docs/actions/getting-started).

## 6. Use REST

Authenticate every request with your API key — send it as `x-api-key: spk_...` or `Authorization: Bearer spk_...`. Both are accepted.

Prefer an importable client? [Download the secret-free Postman Collection
v2.1 starter](/downloads/SocialFanout.postman_collection.json), or import that
URL directly into Postman. Keep the API key only in Postman's local collection
variable. Every included publish request has `dryRun: true` and cannot call a
social provider.

```bash
curl https://socialfanout.com/v1/publish \
  -H "content-type: application/json" \
  -H "x-api-key: spk_..." \
  -d '{
    "accountId": "conn_...",
    "platform": "bluesky",
    "connectionId": "conn_...",
    "text": "Hello from Social Fanout",
    "mediaUrls": [],
    "dryRun": true
  }'
```

That single-target example validates one connected destination without
posting. To fan out, send a `targets` array in one call — up to 20 destinations.
This shorthand uses each platform's connected account:

```bash
curl https://socialfanout.com/v1/publish \
  -H "content-type: application/json" \
  -H "x-api-key: spk_..." \
  -d '{
    "text": "Hello from Social Fanout",
    "targets": ["bluesky", "twitter", "discord"],
    "dryRun": true
  }'
```

To pin an exact account, replace a platform string with an object such as
`{"platform":"bluesky","accountId":"conn_..."}` using its real connection ID.
Always pin accounts when more than one is connected on the same platform.

These examples validate authentication, routing, and plan entitlements without
calling a provider or consuming publish quota. Change `dryRun` to `false` only
when the selected customer-owned destinations and content are approved for a
real publication.

You get back a per-target `results` array and a `summary` with `requested`, `succeeded`, and `failed` counts. Top-level `ok` is `true` only if every target succeeded. See the [API reference](/docs/api.md) for the full response shape.

### REST request keys

If you send an `Idempotency-Key`, use a validation-only key for the dry run.
After approval, set `dryRun: false` and use a distinct key for the live attempt.
A cached key cannot switch between validation and live mode; that returns
`409 idempotency_mode_conflict` without dispatching the conflicting request.
Keep the live key and body unchanged while checking an unclear outcome;
a new key can create a duplicate post. Legacy idempotency does not serialize
concurrent requests or make partial-fanout retries safe.

## 7. Use Claude Desktop or another local MCP client

### Install the Claude Desktop extension

[Install in Claude Desktop](/downloads/socialfanout.mcpb?v=relay-20261102): download
`socialfanout.mcpb`, the Social Fanout extension 0.1.7 for Claude Desktop on
macOS and Windows.
SHA256: `5f07a0a6d31c6ab458808d5481686e4e866e95a62f8d6a42541c6b19d3d1ce94`.

1. Open the downloaded file. Claude Desktop shows an install screen and runs
   the extension with the Node.js it ships with.
2. Paste your Social Fanout API key into the masked field. Use the key your
   accounts are connected to. The extension only connects to
   `https://socialfanout.com`, so there is no address to set.
3. Ask Claude to list your connections, then dry-run with `dryRun: true`
   before you approve a live publish.

To check the download first, compare `shasum -a 256 socialfanout.mcpb` (macOS)
or `Get-FileHash socialfanout.mcpb` (Windows PowerShell) with the SHA256 above.
If you added Social Fanout to `claude_desktop_config.json` by hand earlier,
remove that entry after installing so the tools do not appear twice. The
extension works in Claude Desktop only; it does not add a connector to
claude.ai on the web or on mobile.

### Install the tested package

To set it up by hand instead, with Node.js 18 or newer (including npm)
installed, use this private Claude
Desktop configuration. It downloads the versioned package directly from
SocialFanout, independently of npm's `latest` tag:

```json
{
  "mcpServers": {
    "socialfanout": {
      "command": "npx",
      "args": ["-y", "--package=https://socialfanout.com/downloads/socialfanout-mcp-0.1.7.tgz", "socialfanout-mcp"],
      "env": {
        "FANOUT_API_KEY": "your-fanout-api-key"
      }
    }
  }
}
```

Replace the key placeholder privately. Merge only the `socialfanout` entry
into existing `mcpServers`; do not overwrite other servers. Save and restart
Claude Desktop. The packaged command defaults to `https://socialfanout.com`;
set `FANOUT_API_BASE_URL` only to use another API instance. Start by listing
connections, then validate with an explicit boolean `dryRun: true`.

[Download the same 0.1.7 archive](/downloads/socialfanout-mcp-0.1.7.tgz).
Use the `--package` command on this page, or install the pinned npm version
with `npx -y socialfanout-mcp@0.1.7`.
Call `fanout_publishing_capabilities` before composing: it reads implemented
formats, media limits, required selectors and receipt behavior for your owned
connections without contacting providers. Configuration readiness and stored
health do not prove live account permission. Unknown or limited connections
remain visible with explanations.
SHA256: `64860f9afd359b05619b48bbf4f112d0595baa7d84eb44a82b9cf701f2c4958a`.
The same 0.1.7 archive is available from npm; use the explicit version to keep
your client configuration pinned.

Claude Desktop uses a local `mcpServers` configuration; this is not a remote
connector URL for claude.ai or ChatGPT. Keep the key in private client
configuration or its environment, never in chat, a shared config, or source
control. Other local MCP clients can use the same command, arguments, and
environment settings. The 0.1.7 package exposes an optional boolean
`fanout_publish_post.dryRun`: set it to `true` for a no-send preflight.
It records a dry-run job but never calls a social provider or consumes publish
quota. Omitted or `false` keeps the existing live-publish behavior and requires
explicit approval of the content, destination, and schedule.

Do not use the older npm release (`socialfanout-mcp` version 0.1.1) for a
no-send test: it does not support `dryRun`. The versioned 0.1.7 download above
includes the fix and is also available on npm as `socialfanout-mcp@0.1.7`. Confirm the boolean field is
present in your client's tool schema. If absent, use only read tools or the
REST/GPT Action dry-run flow, not the MCP publish tool.

### Already installed an older version?

Your MCP client keeps running the package version it was first set up with, so
an earlier setup (0.1.4, for example) stays on that version until you replace
it. To move to 0.1.7:

- **Claude Code:** remove the old entry, then add it again with your saved key
  in place of the placeholder:

  ```bash
  claude mcp remove socialfanout
  claude mcp add --env FANOUT_API_KEY=your-fanout-api-key --transport stdio socialfanout \
    -- npx -y --package=https://socialfanout.com/downloads/socialfanout-mcp-0.1.7.tgz socialfanout-mcp
  ```

  Run both in the project folder where you first added Social Fanout: Claude
  Code saves servers per project by default. If remove says there is no server
  named socialfanout, switch to that folder first. If you added it with
  `--scope user`, run `claude mcp remove socialfanout -s user` instead.
  `claude mcp list` shows the package URL each server runs; it should end in
  `socialfanout-mcp-0.1.7.tgz`.
- **Claude Desktop:** install the extension above, then delete the old
  `socialfanout` entry from `claude_desktop_config.json`, or replace that
  entry with the 0.1.7 configuration above. Restart Claude Desktop either way.
- **Cursor:** remove the `socialfanout` server in Cursor's MCP settings, then
  add it again with the 0.1.7 command and arguments shown above (the
  `--package` URL ends in `socialfanout-mcp-0.1.7.tgz`) and your saved key.

For the client safety checklist, see [Social Fanout for AI agents](/docs/agents.md).

## Notes

- Limits are scoped to API keys.
- Each destination counts separately when its provider accepts the publish request. Dry runs, scheduling alone, and requests rejected before provider acceptance do not use your allowance. An accepted request still counts if delivery fails later; acceptance does not prove a post is live. Check unclear outcomes before retrying.
- The 7-day trial allows up to 300 destination publishes in total. Builder and Pro allow
  3,000 destination publishes a month. After the trial, posting pauses until you pick a plan.
- Comments, replies, and messages are included in Pro and in the 7-day trial.
- Paid plan limits are visible in the dashboard for the selected API key.
- Paid checkout upgrades the exact customer-owned key selected before
  payment. The signed Stripe webhook completes that upgrade even if the
  browser never returns.
- Public TikTok Direct Post is unavailable until TikTok approves it. Facebook Page publishing, standalone Instagram
  Publishing, and Threads publishing are approved and live for eligible
  accounts. Facebook Page
  Comments and Messenger are independently approved, Published, and available
  to eligible Page admins after separate per-Page authorization. Comments
  replies are sent only on an explicit request, and the dashboard requires a
  human click. Messenger remains customer-initiated, text-only, and inside 24
  hours. Instagram Comments and Messages are available
  for eligible Professional accounts after separate authorization for each.
  Comments supports explicit replies, hide/unhide, and deletion of app-created
  replies. Messages supports customer-initiated, text-only replies inside 24
  hours; automatic replies and media replies are not offered. Comments and
  replies on TikTok are unavailable for production use. That feature needs its
  own TikTok app, which requires provider approval, an eligible account grant,
  and native comment/reply verification before activation. Pinterest publishing
  is available: each Pin needs one image URL and a public Board you choose, and
  can carry a title and a destination link. Pins publish immediately; scheduling
  is not available. YouTube remains Limited pending required Google/YouTube reviews and live upload verification.
