---
name: social-fanout-publishing
description: Inspect Social Fanout connections and capabilities, dry-run finished social content, publish or schedule to explicitly selected connected accounts, and review or cancel resulting jobs. Use only for Social Fanout publishing workflows, not drafting, direct messages, comments, analytics, advertising, or subscription purchases.
---

# Social Fanout publishing

Use Social Fanout only for accounts returned by the signed-in user's connector.
Never request API keys or social-platform credentials in chat.

## Read and prepare

- For readiness questions, list the user's connections and read publishing
  capabilities. Keep unknown, limited, and unavailable states explicit.
- Check the selected account's current format, media, selector, and scheduling
  requirements before preparing a call.
- The MCP publish tool handles one account per call. For multiple destinations,
  make a separate call for each account in the user's approved destination set.
- Use the selected connection ID as `accountId`; if `connectionId` is supplied,
  it must match `accountId`.

## Publish safely

1. Dry-run the exact content, destination, media, provider-specific options,
   and schedule before a live publish or schedule.
2. Keep the short-lived `confirmationToken` and `confirmationExpiresAt` returned by a
   successful dry run. For the live call, pass that same token unchanged with
   `dryRun: false` and the exact same content, destination, media,
   provider-specific options, and schedule.
3. Treat a clear user request containing the exact content, account, and timing
   as authorization. If any of those are ambiguous, ask before the live call.
4. Do not silently change content, destination, privacy, media, options, or
   schedule between the dry run and live call. If anything changes or the token
   expires, repeat the dry run and use the new token.
5. Report each account's result separately. An accepted request is not proof
   that the native post is visible; use the returned job status and provider
   receipt.

Cancel a scheduled job only when the user clearly requests that cancellation.
Read the job first when its current state is unknown, and report the durable
canceled or non-cancelable result.

If an entitlement blocks an action, explain only that the current entitlement
does not include it. Do not initiate a subscription, promote an upgrade, or
return a checkout link.
