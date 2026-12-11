# Self-hosting Social Fanout

Social Fanout is one Node.js process. It serves the REST API, the dashboard and
the site pages, and it publishes to social networks through developer apps that
you register yourself.

This is the first self-hosting release. The hosted service at
[socialfanout.com](https://socialfanout.com) has run this code in production;
running it from a clean checkout on your own server is new. The limits we know
about are listed at the end. If a step here does not match what you see, please
open an issue.

## What you need

| Need | For |
| --- | --- |
| Node.js 22, or Docker | Running the server. |
| A [Supabase](https://supabase.com) project | Storage that survives a restart, and dashboard sign-in. The free tier is enough to start. A self-hosted Supabase works too. |
| A public HTTPS address | Networks that connect through OAuth send the browser back to this address. |
| A developer app on each network | Every network except Bluesky. Each platform reviews apps on its own schedule. |

Plain PostgreSQL without Supabase is not supported: the server talks to the
database through the Supabase client, and the schema uses Supabase's `auth` and
`storage` schemas.

## 1. Look around without a database

```bash
git clone https://github.com/Muse-Nexus/social-fanout.git
cd social-fanout
npm ci
npm run build
API_KEYS=replace-with-a-long-random-string npm start
```

`API_KEYS` is a comma-separated list of keys the server accepts in the
`x-api-key` header. Treat them as operator keys: a key listed here can read
every account's jobs, logs and billing events in the dashboard API, so keep
the list short, long and random, and give customers keys created in the
dashboard instead. In this mode the server prints a warning that persistence
is not configured: connections, jobs and keys created at runtime live in memory
and are lost on restart. The API works; the dashboard does not, because it
signs people in through Supabase.

```bash
curl http://localhost:3000/health
curl http://localhost:3000/health/ready
curl http://localhost:3000/v1/providers -H "x-api-key: replace-with-a-long-random-string"
```

## 2. Add the database

1. Create a Supabase project.
2. Apply the schema with the [Supabase CLI](https://supabase.com/docs/guides/cli):

   ```bash
   supabase link --project-ref <your-project-ref>
   supabase db push --dry-run
   supabase db push
   ```

   This runs the files in `supabase/migrations/` in order.
3. Give the server the project's address and keys:

   ```bash
   SUPABASE_URL=https://<your-project-ref>.supabase.co
   SUPABASE_ANON_KEY=<anon key>
   SUPABASE_SERVICE_ROLE_KEY=<service role key>
   ```

The service role key can read and write everything in the project. Keep it on
the server and out of version control.

## 3. Set the public address and secrets

Copy `selfhost.env.example` to `.env` and fill it in. The settings that matter
first:

| Setting | What to put there |
| --- | --- |
| `PUBLIC_BASE_URL` | The HTTPS address people use to reach your instance. |
| `OAUTH_REDIRECT_URI` | `<PUBLIC_BASE_URL>/v1/oauth/callback` |
| `EMAIL_SIGNOFF` | Optional. Who signs the comp-offer email; empty means "The Social Fanout team". |
| `OAUTH_STATE_SECRET` | A random string of at least 16 characters. The server refuses to start in production with the built-in default. |
| `API_KEYS` | Optional once the database is in place, where keys are created in the dashboard and stored hashed. The value `dev-api-key` is refused in production. |
| `API_KEY_REVEAL_SECRET` | Optional. Lets a key's owner view it again later; without it a key is shown once. |

`.env.example` lists every setting the server reads, with comments.

## 4. Run it

In production mode, which is what `NODE_ENV=production` and the container
both select, the server refuses to start unless three things are true: the
database from step 2 is configured, `PUBLIC_BASE_URL` is an HTTPS address, and
`OAUTH_STATE_SECRET` is set to your own value. Do steps 2 and 3 first.

With Node.js:

```bash
npm ci
npm run build
NODE_ENV=production npm start
```

With Docker:

```bash
cp selfhost.env.example .env   # then edit .env
docker compose up -d --build
```

The container listens on port 3000 and answers `/health` (the process is up)
and `/health/ready` (its stores are reachable; it returns 503 while the
database cannot be reached). Put a reverse proxy with TLS in
front of it.

## 5. Connect networks

Bluesky needs no developer app. Connect it with an app password, through the
dashboard or the API:

```bash
curl -X POST https://<your-address>/v1/connections \
  -H "x-api-key: <your key>" \
  -H "Content-Type: application/json" \
  -d '{
    "provider": "bluesky",
    "handle": "you.bsky.social",
    "credentials": { "identifier": "you.bsky.social", "appPassword": "xxxx-xxxx-xxxx-xxxx" }
  }'
```

The other networks connect through OAuth in the dashboard, which needs the
database, the public HTTPS address and that network's developer app. Register
the app with the network, add your redirect address there, and set its
settings:

| Network | Settings |
| --- | --- |
| X | `TWITTER_CLIENT_ID`, `TWITTER_CLIENT_SECRET`, `TWITTER_REDIRECT_URI` |
| LinkedIn profiles | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REDIRECT_URI` |
| LinkedIn Pages | `LINKEDIN_PAGES_CLIENT_ID`, `LINKEDIN_PAGES_CLIENT_SECRET`, `LINKEDIN_PAGES_REDIRECT_URI` |
| Facebook Pages | `META_APP_ID`, `META_APP_SECRET`, `META_REDIRECT_URI` |
| Instagram | `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`, `INSTAGRAM_REDIRECT_URI` |
| Threads | `THREADS_APP_ID`, `THREADS_APP_SECRET`, `THREADS_REDIRECT_URI` |
| TikTok | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `TIKTOK_REDIRECT_URI` |
| Pinterest | `PINTEREST_APP_ID`, `PINTEREST_APP_SECRET`, `PINTEREST_REDIRECT_URI` |
| Reddit | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_REDIRECT_URI`, `REDDIT_USER_AGENT` |
| YouTube | `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REDIRECT_URI` |
| Discord | `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_REDIRECT_URI` |

A network's `*_REDIRECT_URI` falls back to `OAUTH_REDIRECT_URI` when it is not
set, so most installs only need the ID and the secret.

A new developer app is usually limited to your own accounts, or to a short
list of testers, until the platform has reviewed it. What a network lets your
app do is decided by that review, not by this software. `GET /v1/providers`
shows what your instance has configured.

Always send `"dryRun": true` first. A dry run checks routing and limits and
does not call the network.

## What is off until you configure it

These parts exist for the hosted service and do nothing without their own
settings:

- **Billing.** Without the `STRIPE_*` settings there is no checkout.
- **Email.** Without `RESEND_API_KEY` no email is sent.
- **Text messages, marketing lists, ads measurement.** Each needs its own keys.
- **Analytics and the updates signup on the site pages.** The pages in
  `public/` are the hosted site's own. Their analytics script and updates form
  check the address they are served from and only run on socialfanout.com.

## Updating

```bash
git pull
supabase db push --dry-run
supabase db push
npm ci && npm run build
```

Then restart the server. Apply the database changes before starting the new
version, and stop the old version first when a release note says a migration
needs that.

## Known limits of this release

- The database migrations were written one at a time against the hosted
  service's project. Applying all of them to a brand-new project is the path
  with the least mileage. Run `supabase db push --dry-run` first and report
  anything that fails.
- The site pages under `public/` describe the hosted service, including its
  prices. Replace them if your instance is public.
- Some settings and messages still assume the hosted address. Set
  `PUBLIC_BASE_URL` and the redirect addresses explicitly.
- Network support is only as broad as the access your own developer apps have
  been granted.
