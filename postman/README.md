# Social Fanout Postman collection

This directory contains a secret-free Postman Collection v2.1 starter for the
hosted Social Fanout REST API.

## Import and configure

1. Import `SocialFanout.postman_collection.json` from this directory, or import
   the stable hosted URL
   `https://socialfanout.com/downloads/SocialFanout.postman_collection.json`
   directly into Postman.
2. Set `apiKey` to a Social Fanout key in Postman's local collection-variable
   value. Do not save or export that secret into source control.
3. Run **List customer-owned connections**, then set `connectionId` and
   `platform` to one returned connection.
4. Run **Dry-run one destination**. A successful `202` response stores its
   diagnostic `jobId` for **Get one publish job**.

The default `baseUrl` is `https://socialfanout.com`.

## Safety boundary

- Both included publish examples set `dryRun` to `true`. They can create a job
  receipt, but they do not call a provider or consume publish quota.
- Do not set `dryRun` to `false` until the target is a currently approved,
  customer-owned connection and the content is authorized for publication.
- Provider readiness varies with app approval, OAuth scopes, account
  permissions, and upstream health. Check **List provider capabilities** and
  the current connection before publishing.
- Keep API keys only in Postman's local/current variable value. The checked-in
  collection intentionally contains no key, OAuth token, customer identifier,
  webhook secret, or example production receipt.
- Health and readiness responses establish runtime status only. They do not
  prove provider approval, customer activation, retained use, or sellability.

## Deliberately excluded

The starter collection omits OAuth callbacks, direct credential creation,
billing changes, webhook registration/deletion, connection deletion, job
cancellation, inbox moderation, and live publishing. Those operations mutate
provider, customer, billing, or production state and need their own explicit
operator decision.
