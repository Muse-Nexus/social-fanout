# Social Fanout

Social Fanout connects Claude to social accounts you have already connected to
Social Fanout. It can inspect account-specific publishing capabilities, dry-run
a post without contacting the social provider, publish now or schedule for
later, review durable job status and provider receipts, and cancel an unclaimed
scheduled post. The MCP publishing tool handles one selected account per call.

Provider availability depends on Social Fanout configuration, provider
approval, account permissions, media rules, and upstream API status. A Social
Fanout acceptance is not proof that a native post is live; inspect the returned
account result and job status.

## Install

In Claude Code 2.1.275 or later:

```
/plugin install social-fanout --marketplace Muse-Nexus/socialfanout-agent-kit
```

## Before using the plugin

You need a Social Fanout account and at least one eligible connected social
account. Claude connects to the hosted MCP service at
`https://socialfanout.com/mcp` and starts the Social Fanout sign-in flow when
authentication is required. Do not paste API keys or social-platform tokens
into chat or plugin files.

## Safe publishing workflow

1. List connected accounts and inspect publishing capabilities.
   Use the selected connection ID as `accountId`; optional `connectionId` must
   match it.
2. Dry-run the exact content, destination, media, provider-specific options,
   and schedule. A successful dry run returns a short-lived
   `confirmationToken` and `confirmationExpiresAt`.
3. Review the dry-run result and any validation or entitlement error.
4. Publish or schedule only when the user's request clearly authorizes the
   exact action. Reuse the dry run's `confirmationToken` unchanged with the
   exact same publish fields and `dryRun: false`.
5. If the token expires or any content, destination, media, option, or schedule
   changes, repeat the dry run and use the new token.
6. Report each account's receipt separately; do not treat an accepted request
   as native visibility.

For multiple destinations, invoke the publishing tool once per explicitly
approved account. Canceling a scheduled job is also a write action and should
match the user's intent.

## Data handling

The connector sends the signed-in account context and the fields needed for
the requested operation to Social Fanout. Publishing can include post text,
media URLs, a selected connection or account identifier, provider-specific
options, and a schedule. Social platform credentials remain on Social Fanout's
servers and are not returned to Claude.

Social Fanout records content-free connector events when an OAuth application
is authorized or revoked and when a hosted tool is called:
`mcp_connector_authorized`, `mcp_connector_revoked`, and `mcp_tool_called`.
These events can
include the event or tool name, outcome, dry-run state, trusted source/product
classification when an exact OAuth client identity is configured, opaque
internal key and grant identifiers, a key fingerprint, a one-way hash of the
OAuth client ID, and timestamps. They exclude post text, media URLs,
destination or social-account identifiers, email addresses, access tokens, raw
API keys, and the raw OAuth client ID.

Social Fanout uses these events for security, audit, support, reliability,
capacity planning, and trusted Claude/OpenAI attribution—not behavioral
advertising or model training. Connector grants remain until revoked, the
selected key becomes unavailable, or the account is deleted. Connector events
remain until account deletion or operational cleanup; no fixed automatic purge
interval is currently claimed. Users can block future connector calls from
**Dashboard → Authorized assistants**. Revocation does not immediately erase
historical content-free events.

- [Documentation](https://socialfanout.com/connectors?ref=g1-claude-plugin&utm_source=claude&utm_medium=plugin_directory&utm_campaign=socialfanout_plugin&utm_content=docs#connect)
- [Privacy policy](https://socialfanout.com/privacy)
- [Terms](https://socialfanout.com/terms)
- [Support](https://socialfanout.com/faq?ref=g1-claude-plugin&utm_source=claude&utm_medium=plugin_directory&utm_campaign=socialfanout_plugin&utm_content=support)

Social Fanout is built by Muse Nexus.
