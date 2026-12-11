# Social Fanout

Publish one post to the social accounts you choose, from an API call or from
the AI assistant you already use. Each destination reports back on its own, so
you can see what went out and what did not.

Social Fanout is a publishing layer: a REST API, an MCP server for AI agents, a
scheduler and a small dashboard. It is not a content calendar or an analytics
suite.

There are two ways to use it.

- **Hosted.** [socialfanout.com](https://socialfanout.com) runs it for you,
  with the platform developer apps and reviews already in place. There is a
  7-day trial with no card; after that Builder is $5.99/month and Pro is
  $7.99/month. X has its own allowance there: 100 text-only X posts per API
  key each month are included, and X posts that carry a link use prepaid
  Link Packs (40 for $10).
- **Self-hosted.** This repository, under AGPL-3.0. You bring a server, a
  Supabase project and your own platform developer apps. Start with
  [SELF_HOSTING.md](SELF_HOSTING.md).

## What it does

- `POST /v1/publish` sends one post to as many as 20 targets in one request and
  returns a separate result for each target.
- `dryRun: true` checks routing and limits without calling the social network.
- Posts can be published now or scheduled for later through the same request.
- An MCP server lets Claude, Cursor and other MCP clients list your connected
  accounts and publish with your approval.
- Signed outbound webhooks report what happened to each post.
- The dashboard connects accounts, creates API keys and shows past posts.

## Try it in two minutes

You need Node.js 22.

```bash
git clone https://github.com/Muse-Nexus/social-fanout.git
cd social-fanout
npm ci
npm run build
API_KEYS=replace-with-a-long-random-string npm start
```

The server listens on port 3000. Without a database it keeps everything in
memory and says so when it starts, so connected accounts are gone after a
restart. That is enough to look around:

```bash
curl http://localhost:3000/health

curl http://localhost:3000/v1/providers \
  -H "x-api-key: replace-with-a-long-random-string"
```

Bluesky needs only an app password, which makes it the quickest first
connection:

```bash
curl -X POST http://localhost:3000/v1/connections \
  -H "x-api-key: replace-with-a-long-random-string" \
  -H "Content-Type: application/json" \
  -d '{
    "provider": "bluesky",
    "handle": "you.bsky.social",
    "credentials": {
      "identifier": "you.bsky.social",
      "appPassword": "xxxx-xxxx-xxxx-xxxx"
    }
  }'

curl -X POST http://localhost:3000/v1/publish \
  -H "x-api-key: replace-with-a-long-random-string" \
  -H "Content-Type: application/json" \
  -d '{"text": "Hello from my own Social Fanout", "targets": ["bluesky"], "dryRun": true}'
```

Remove `"dryRun": true` to publish for real. For storage that survives a
restart, the dashboard, Docker and the other networks, read
[SELF_HOSTING.md](SELF_HOSTING.md).

## Networks

Provider modules are included for Bluesky, Discord, X, LinkedIn (member
profiles and Pages), Facebook Pages, Instagram, Threads, TikTok, Pinterest,
Reddit and YouTube. What each one can do on your own instance depends on the
access that platform has granted to your developer app, and most platforms
review an app before it may post for accounts other than your own.
`GET /v1/providers` on a running instance lists what is configured and how
ready it is.

The hosted service runs on developer apps that have already been through those
reviews. Its current LinkedIn status, as an example of how specific these limits
are: LinkedIn member publishing is available for eligible connected profiles,
with periodic reconnect when LinkedIn does not issue refresh access. LinkedIn
Page publishing works for Pages administered by the connected member under
Development Tier, and refreshable Page connections renew on publish; Standard
Tier review is pending for unrestricted customer Page access.

## Connect an AI client

The MCP server is published as the `socialfanout-mcp` package. This adds the
reviewed 0.1.7 release to Claude Code:

```bash
claude mcp add --env FANOUT_API_KEY=your-fanout-api-key --transport stdio socialfanout -- npx -y --package=https://socialfanout.com/downloads/socialfanout-mcp-0.1.7.tgz socialfanout-mcp
```

SHA256: `64860f9afd359b05619b48bbf4f112d0595baa7d84eb44a82b9cf701f2c4958a`.

It talks to the hosted service unless `FANOUT_API_BASE_URL` points it at your
own instance, for example `http://localhost:3000`. Run a dry run first: a
publish through an AI client is still a real post.

Ready-made skills, plugin manifests and n8n workflows live in
[socialfanout-agent-kit](https://github.com/Muse-Nexus/socialfanout-agent-kit).

## Documentation

- [SELF_HOSTING.md](SELF_HOSTING.md): database, public URL, Docker, platform
  apps and what is switched off by default.
- [public/docs/quickstart.md](public/docs/quickstart.md): first publish, step
  by step.
- [public/docs/api.md](public/docs/api.md): the REST API.
- [public/docs/agents.md](public/docs/agents.md): using it from AI agents.
- [.env.example](.env.example): every setting the server reads, with comments.

## Repository layout

| Path | What it holds |
| --- | --- |
| `src/` | The API server, the provider modules, the MCP server and the dashboard. |
| `public/` | The pages served by the app, including the hosted site's own pages. |
| `dashboard/` | Static dashboard assets. |
| `supabase/migrations/` | The database schema, as ordered SQL migrations. |
| `packages/` | The `socialfanout-mcp` npm package and the Claude Desktop extension. |
| `integrations/` | Plugin bundles for AI assistants. |
| `postman/` | A Postman collection whose publish examples default to dry runs. |
| `tests/` | The test suite. |

## Development

```bash
npm ci
npm ci --prefix scripts/cloudflare-email-worker
npm run typecheck
npm test
npm run dev
```

The second install is for the inbound-email worker, which keeps its own
dependencies and has two test suites. Some other suites need a local
PostgreSQL 16 or 17 and skip themselves when it is not there. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull
request, and [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

Social Fanout is released under the GNU Affero General Public License v3.0; see
[LICENSE](LICENSE). The `socialfanout-mcp` client and the `socialfanout-mcpb` desktop
extension in `packages/`, and the plugin bundles in `integrations/`, carry
their own MIT License files. The two files that
package is built from, `src/mcp/server.ts` and `src/mcp/fanout-client.ts`, are
available under either licence.

The licence covers the software. The Social Fanout and Muse Nexus names and
logos, the photographs, videos and screenshots under `public/`, and the logos
of other companies shown there are not licensed under it; third-party marks
belong to their owners.

White-label or resale of the hosted service is arranged by written agreement:
hello@socialfanout.com.

Copyright © 2026 Muse Nexus LLC.
