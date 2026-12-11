# Security

## Reporting a vulnerability

Please report security problems privately, not in a public issue.

Email hello@socialfanout.com with the subject "Security report for Social
Fanout". Include what you found, how to reproduce it, and which version or
commit you tested. The current policy is published at
<https://socialfanout.com/security>.

Please do not test against accounts or data that are not yours, and do not
publish to social accounts you do not control.

## What is in scope

- The code in this repository.
- The hosted service at socialfanout.com.

A self-hosted instance is the responsibility of whoever runs it. Problems in a
social network's own API belong with that network.

## Notes for people running their own instance

- Keep `SUPABASE_SERVICE_ROLE_KEY`, `OAUTH_STATE_SECRET`,
  `API_KEY_REVEAL_SECRET` and each network's client secret out of version
  control and out of logs.
- Serve the instance over HTTPS only.
- Tokens for connected social accounts are stored in your database, so protect
  the database and the service role key the way you would protect a password.
