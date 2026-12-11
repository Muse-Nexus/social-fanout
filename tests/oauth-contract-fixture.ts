import express from "express";
import { createApp, type CreateAppOptions } from "../src/app.js";
import { createMemoryApiKeyStore, fingerprintApiKey, type ApiKeyAuthRecord } from "../src/lib/api-key-store.js";
import { createMemoryOAuthTransactionStore, isOpaqueOAuthState } from "../src/lib/oauth-transaction-store.js";
import { oauthBrowserCookieName, oauthSecretHash } from "../src/lib/oauth-browser.js";

export const OAUTH_FIXTURE_OWNER = "00000000-0000-4000-8000-000000000001";
export const OAUTH_FIXTURE_SECRET = "b".repeat(43);

/**
 * Provider-route contract fixtures model an already-confirmed owner/browser.
 * The actual sign-in, confirmation, cookies, and CSRF boundary are exercised
 * through HTTP separately in oauth-handoff.test.ts, without this fixture.
 */
export function createOAuthContractApp(options: CreateAppOptions) {
  const base = options.apiKeyStore ?? createMemoryApiKeyStore();
  const fixtures = new Map<string, Promise<ApiKeyAuthRecord>>();
  const fixtureRecords = new Map<string, ApiKeyAuthRecord>();
  for (const raw of options.apiKeys ?? []) {
    fixtures.set(raw, (async () => {
      const created = await base.create("Synthetic OAuth key", OAUTH_FIXTURE_OWNER);
      const found = (await base.lookup(created.key))!;
      const record = { ...found, keyFingerprint: fingerprintApiKey(raw) };
      fixtureRecords.set(record.id, record);
      return record;
    })());
  }
  const keys = { ...base,
    lookup: async (raw: string) => fixtures.get(raw) ?? base.lookup(raw),
    getOwnedRecord: async (userId: string, id: string) => {
      await Promise.all(fixtures.values());
      const fixture = fixtureRecords.get(id);
      return fixture?.userId === userId ? fixture : base.getOwnedRecord(userId, id);
    },
  };
  const transactions = options.oauthTransactionStore ?? createMemoryOAuthTransactionStore({
    isOwnerActive: async transaction => {
      const key = await keys.getOwnedRecord(transaction.ownerUserId, transaction.apiKeyRecordId);
      return key?.keyFingerprint === transaction.apiKeyFingerprint;
    },
  });
  const inner = createApp({ ...options, apiKeys: [], apiKeyStore: keys, oauthTransactionStore: transactions, dashboardUrl: "https://socialfanout.example/dashboard", oauthResolveUserId: async token => token === "fixture-owner-session" ? OAUTH_FIXTURE_OWNER : undefined });
  const app = express();
  app.use(async (request, _response, next) => {
    const state = request.query.state;
    if (request.path.endsWith("/callback") && isOpaqueOAuthState(state)) {
      const transaction = await transactions.getForOwner(state, OAUTH_FIXTURE_OWNER);
      if (transaction) await transactions.bind(state, OAUTH_FIXTURE_OWNER, oauthSecretHash(OAUTH_FIXTURE_SECRET));
      request.headers.cookie = `${oauthBrowserCookieName(state)}=${OAUTH_FIXTURE_SECRET}`;
    }
    next();
  });
  app.use(inner);
  return app;
}
