# Contributing

Thanks for looking at Social Fanout. Bug reports, fixes and provider
improvements are welcome.

## Before you start

- For anything larger than a small fix, open an issue first so the approach can
  be agreed before you write it.
- Report security problems privately; see [SECURITY.md](SECURITY.md).

## Working on the code

You need Node.js 22.

```bash
npm ci
npm ci --prefix scripts/cloudflare-email-worker
npm run typecheck
npm test
npm run dev
```

The second install is for the inbound-email worker in
`scripts/cloudflare-email-worker`, which keeps its own dependencies; two test
suites need it. `npm run dev` starts the server with reload. Without a database it keeps
everything in memory, which is fine for most work on the API and the providers.

Some suites need a local PostgreSQL 16 or 17 and skip themselves when it is not
installed.

## What a good change looks like

- It comes with a test. Provider code is tested against recorded or synthetic
  responses, never against a real account.
- Fixtures are invented. Do not put a real person's name, a real email address,
  a real token or a real account id in a test or an example.
- It does not publish by default. Examples and tests use `dryRun: true` unless
  the point of the test is the live path, and that path is mocked.
- Public pages and documents only claim what the code does. Many of the tests
  under `tests/` exist to keep wording and behaviour in step; if one fails after
  you change copy, the copy and the behaviour have drifted apart.
- Each social network sets its own rules. A change must not work around a
  platform's review, rate limits or terms.

## Licensing

By contributing you agree that your contribution is licensed under the
GNU Affero General Public License v3.0, the licence of this repository. The
`socialfanout-mcp` client and `socialfanout-mcpb` extension in `packages/`
and the plugin bundles in `integrations/` are under the MIT License; contributions there are licensed
under MIT.
