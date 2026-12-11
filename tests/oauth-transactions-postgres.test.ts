// Opt-in real SQL proof. Destructive setup is restricted to a disposable
// loopback database named exactly oauth_test; never use application credentials.
// OAUTH_TEST_PG_URL=postgresql://localhost:55441/oauth_test npm test -- --retry=0 tests/oauth-transactions-postgres.test.ts
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const databaseUrl = process.env.OAUTH_TEST_PG_URL;
const psql = process.env.OAUTH_TEST_PSQL ?? "psql";
const exec = promisify(execFile);
const fingerprint = "a".repeat(64);
const ownerUserId = "00000000-0000-0000-0000-000000000001";
const otherUserId = "00000000-0000-0000-0000-000000000002";
const browserHash = "e".repeat(64);
const verifier = "synthetic-pkce-verifier-" + "v".repeat(43);
const migrations = [
  "supabase/migrations/20260906230000_provider_oauth_transactions.sql",
  "supabase/migrations/20260924010000_delegated_instagram_oauth.sql",
  "supabase/migrations/20261021092021_reject_non_delegated_instagram_handoffs.sql",
];
// Exclude libpq environment overrides (especially PGHOSTADDR/PGSERVICE) that
// could silently redirect a reviewed loopback URL to another database.
const psqlEnvironment = { PATH: process.env.PATH, LANG: "C", LC_ALL: "C" };

function assertDisposableTarget(value: string): void {
  let target: URL;
  try { target = new URL(value); } catch { throw new Error("Only a disposable loopback oauth_test database is permitted"); }
  if (!["postgres:", "postgresql:"].includes(target.protocol)
      || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)
      || target.pathname !== "/oauth_test" || target.search || target.hash) {
    throw new Error("Only a disposable loopback oauth_test database without connection overrides is permitted");
  }
}
function argumentsFor(statement: string): string[] {
  assertDisposableTarget(databaseUrl!);
  return [databaseUrl!, "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", statement];
}
function sql(statement: string): string {
  return execFileSync(psql, argumentsFor(statement), {
    encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: psqlEnvironment, timeout: 30_000,
  }).trim();
}
async function concurrentSql(statement: string): Promise<string> {
  return (await exec(psql, argumentsFor(statement), { env: psqlEnvironment, timeout: 30_000 })).stdout.trim();
}
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
function payload(patch: Record<string, string> = {}): Record<string, string> {
  return { ownerUserId, authorizationUrl: "https://provider.example/oauth/authorize?client_id=synthetic", apiKeyFingerprint: fingerprint, apiKeyRecordId: "synthetic-owner", provider: "twitter", nonce: "b".repeat(32), issuedAt: "2000-01-01T00:00:00Z", pkceCodeVerifier: verifier, returnTo: "/", ...patch };
}
function createStatement(hash: string, data = payload()): string {
  return `select public.create_provider_oauth_transaction(${literal(hash)},${literal(JSON.stringify(data))}::jsonb);`;
}
function consumeStatement(hash: string, expectedProvider: string | null = "twitter", binding: string | null = browserHash): string {
  return `select coalesce(public.consume_provider_oauth_transaction(${literal(hash)},${expectedProvider === null ? "null" : literal(expectedProvider)},${binding === null ? "null" : literal(binding)})::text,'null');`;
}
function pendingStatement(hash: string, owner = ownerUserId): string {
  return `select coalesce(public.get_provider_oauth_transaction_for_owner(${literal(hash)},${literal(owner)}::uuid)::text,'null');`;
}
function bindStatement(hash: string, owner = ownerUserId, binding = browserHash): string {
  return `select coalesce(public.bind_provider_oauth_transaction(${literal(hash)},${literal(owner)}::uuid,${literal(binding)})::text,'null');`;
}
function delegatedPayload(patch: Record<string, string> = {}): Record<string, string> {
  return payload({
    provider: "instagram",
    useCase: "publishing",
    handoffMode: "delegated_instagram",
    expectedAccountHandle: "expected.account",
    ...patch,
  });
}
function delegatePendingStatement(hash: string): string {
  return `select coalesce(public.get_provider_oauth_transaction_for_delegate(${literal(hash)})::text,'null');`;
}
function delegateBindStatement(hash: string, binding = browserHash): string {
  return `select coalesce(public.bind_provider_oauth_transaction_for_delegate(${literal(hash)},${literal(binding)})::text,'null');`;
}
function create(hash: string, data = payload(), shouldBind = true): void {
  expect(sql(`set role service_role; ${createStatement(hash, data)}`)).toBe("t");
  if (shouldBind) expect(JSON.parse(sql(`set role service_role; ${bindStatement(hash)}`))).not.toBeNull();
}
function consume(hash: string, provider: string | null = "twitter", binding: string | null = browserHash): Record<string, string> | null {
  return JSON.parse(sql(`set role service_role; ${consumeStatement(hash, provider, binding)}`));
}
function expectScrubbed(hash: string): void {
  expect(sql(`select payload is null and consumed_at is not null from public.provider_oauth_transactions where state_hash=${literal(hash)}`)).toBe("t");
}

describe("OAuth SQL harness safety", () => {
  it.each([
    "postgresql://db.example.com/oauth_test", "postgresql://127.0.0.2/oauth_test",
    "postgresql://127.0.0.1/postgres", "postgresql://127.0.0.1/oauth_test?hostaddr=203.0.113.1",
    "postgresql://127.0.0.1/oauth_test?service=production", "postgresql://127.0.0.1/oauth_test#fragment",
    "https://127.0.0.1/oauth_test", "not a database URL",
  ])("rejects unsafe target before any subprocess: %s", (target) => {
    expect(() => assertDisposableTarget(target)).toThrow("disposable loopback oauth_test");
  });
  it.each(["postgresql://127.0.0.1:55441/oauth_test", "postgresql://localhost/oauth_test", "postgresql://[::1]/oauth_test"])("permits an exact disposable loopback target: %s", target => {
    expect(() => assertDisposableTarget(target)).not.toThrow();
  });
});

describe.skipIf(!databaseUrl)("OAuth transactions real isolated PostgreSQL", () => {
  beforeAll(() => {
    assertDisposableTarget(databaseUrl!);
    expect(sql("select current_database()")).toBe("oauth_test");
    sql(`drop schema public cascade; create schema public;
      create table public.api_keys(id text primary key, revoked_at timestamptz, key_fingerprint text, user_id uuid);
      do $$ begin
        if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
        if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
        if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
      end $$;
      grant usage on schema public to anon,authenticated,service_role;`);
    // Always execute the shipped SQL, never a test reimplementation of its RPCs.
    for (const migration of migrations) sql(readFileSync(migration, "utf8"));
  });
  beforeEach(() => {
    sql(`truncate public.provider_oauth_transactions,public.api_keys;
      insert into public.api_keys(id,key_fingerprint,user_id) values ('synthetic-owner','${fingerprint}','${ownerUserId}');`);
  });

  it("stores only a state hash and uses a ten-minute database-clock expiry", () => {
    const hash = "1".repeat(64);
    create(hash);
    expect(sql(`select expires_at-created_at=interval '10 minutes' and created_at>now()-interval '1 minute' and (payload->>'issuedAt')::timestamptz=created_at from public.provider_oauth_transactions where state_hash='${hash}'`)).toBe("t");
    const columns = sql("select string_agg(column_name,',' order by ordinal_position) from information_schema.columns where table_schema='public' and table_name='provider_oauth_transactions'").split(",");
    expect(columns).toEqual(expect.arrayContaining(["state_hash", "browser_hash", "bound_at"]));
    expect(columns).not.toContain("state");
    expect(consume(hash)).toMatchObject({ apiKeyRecordId: "synthetic-owner", apiKeyFingerprint: fingerprint, provider: "twitter", pkceCodeVerifier: verifier, returnTo: "/" });
    // The committed RPC result cannot be observed while its verifier remains stored.
    expectScrubbed(hash);
    expect(consume(hash)).toBeNull();
  });

  it("twenty independent clients consume exactly once and scrub the verifier", async () => {
    const hash = "2".repeat(64);
    create(hash);
    const results = (await Promise.all(Array.from({ length: 20 }, () => concurrentSql(`set role service_role; ${consumeStatement(hash)}`)))).map(value => JSON.parse(value));
    expect(results.filter(value => value !== null)).toHaveLength(1);
    expect(results.find(value => value !== null)).toMatchObject({ pkceCodeVerifier: verifier });
    expectScrubbed(hash);
    expect(sql("select count(*) from public.provider_oauth_transactions")).toBe("1");
  }, 30_000);

  it("requires the matching owner handoff and permits browser binding only once", () => {
    const hash = "f".repeat(64);
    create(hash, payload(), false);
    expect(consume(hash)).toBeNull();
    expect(JSON.parse(sql(`set role service_role; ${pendingStatement(hash, otherUserId)}`))).toBeNull();
    expect(JSON.parse(sql(`set role service_role; ${bindStatement(hash, otherUserId)}`))).toBeNull();
    expect(sql(`select payload is not null and consumed_at is null and browser_hash is null and bound_at is null from public.provider_oauth_transactions where state_hash='${hash}'`)).toBe("t");
    expect(JSON.parse(sql(`set role service_role; ${pendingStatement(hash)}`))).toMatchObject({ ownerUserId, provider: "twitter" });
    expect(JSON.parse(sql(`set role service_role; ${bindStatement(hash)}`))).toMatchObject({ ownerUserId, provider: "twitter" });
    expect(JSON.parse(sql(`set role service_role; ${bindStatement(hash)}`))).toBeNull();
    expect(JSON.parse(sql(`set role service_role; ${pendingStatement(hash)}`))).toBeNull();
    for (const binding of [null, "d".repeat(64), "invalid-binding"]) {
      expect(consume(hash, "twitter", binding)).toBeNull();
      expect(sql(`select payload is not null and consumed_at is null and browser_hash='${browserHash}' from public.provider_oauth_transactions where state_hash='${hash}'`)).toBe("t");
    }
    expect(consume(hash)).toMatchObject({ provider: "twitter" });
    expectScrubbed(hash);
  });

  it("twenty competing owner handoffs bind exactly one browser before consumption", async () => {
    const hash = "0".repeat(64);
    create(hash, payload(), false);
    const browsers = Array.from({ length: 20 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    const results = (await Promise.all(browsers.map(binding => concurrentSql(`set role service_role; ${bindStatement(hash, ownerUserId, binding)}`)))).map(value => JSON.parse(value));
    expect(results.filter(value => value !== null)).toHaveLength(1);
    const winner = results.findIndex(value => value !== null);
    const storedBinding = sql(`select browser_hash from public.provider_oauth_transactions where state_hash='${hash}'`);
    expect(storedBinding).toBe(browsers[winner]);
    expect(consume(hash, "twitter", browsers[(winner + 1) % browsers.length]!)).toBeNull();
    expect(consume(hash, "twitter", browsers[winner]!)).toMatchObject({ provider: "twitter" });
    expectScrubbed(hash);
  }, 30_000);

  it("lets a delegated Instagram capability inspect and bind only its exact marked transaction", () => {
    const delegatedHash = "da".repeat(32);
    create(delegatedHash, delegatedPayload(), false);
    expect(JSON.parse(sql(`set role service_role; ${delegatePendingStatement(delegatedHash)}`))).toMatchObject({
      provider: "instagram",
      useCase: "publishing",
      handoffMode: "delegated_instagram",
      expectedAccountHandle: "expected.account",
      apiKeyFingerprint: fingerprint,
    });
    expect(JSON.parse(sql(`set role service_role; ${delegateBindStatement(delegatedHash)}`))).toMatchObject({ expectedAccountHandle: "expected.account" });
    expect(JSON.parse(sql(`set role service_role; ${delegateBindStatement(delegatedHash)}`))).toBeNull();
    expect(consume(delegatedHash, "instagram")).toMatchObject({ expectedAccountHandle: "expected.account" });
    expectScrubbed(delegatedHash);

    const ordinaryHash = "db".repeat(32);
    create(ordinaryHash, payload(), false);
    expect(JSON.parse(sql(`set role service_role; ${delegatePendingStatement(ordinaryHash)}`))).toBeNull();
    expect(JSON.parse(sql(`set role service_role; ${delegateBindStatement(ordinaryHash)}`))).toBeNull();
    expect(sql(`select browser_hash is null and bound_at is null from public.provider_oauth_transactions where state_hash='${ordinaryHash}'`)).toBe("t");
  });

  it.each([undefined, "publishing", "comments", "messages"])("keeps ordinary Instagram %s on the owner handoff instead of delegated access", (useCase) => {
    const hash = "af".repeat(32);
    create(hash, payload({ provider: "instagram", ...(useCase ? { useCase } : {}) }), false);
    expect(JSON.parse(sql(`set role service_role; ${delegatePendingStatement(hash)}`))).toBeNull();
    expect(JSON.parse(sql(`set role service_role; ${delegateBindStatement(hash)}`))).toBeNull();
    expect(sql(`select browser_hash is null and bound_at is null from public.provider_oauth_transactions where state_hash='${hash}'`)).toBe("t");
    expect(JSON.parse(sql(`set role service_role; ${pendingStatement(hash, otherUserId)}`))).toBeNull();
    expect(JSON.parse(sql(`set role service_role; ${pendingStatement(hash)}`))).toMatchObject({ provider: "instagram", ownerUserId });
    expect(JSON.parse(sql(`set role service_role; ${bindStatement(hash)}`))).toMatchObject({ provider: "instagram", ownerUserId });
    expect(consume(hash, "instagram")).toMatchObject({ provider: "instagram", ownerUserId });
    expectScrubbed(hash);
  });

  it("atomically binds a delegated Instagram capability to exactly one browser", async () => {
    const hash = "dc".repeat(32);
    create(hash, delegatedPayload(), false);
    const browsers = Array.from({ length: 20 }, (_, i) => (i + 21).toString(16).padStart(64, "0"));
    const results = (await Promise.all(browsers.map(binding => concurrentSql(`set role service_role; ${delegateBindStatement(hash, binding)}`)))).map(value => JSON.parse(value));
    expect(results.filter(value => value !== null)).toHaveLength(1);
    const winner = results.findIndex(value => value !== null);
    expect(consume(hash, "instagram", browsers[(winner + 1) % browsers.length]!)).toBeNull();
    expect(consume(hash, "instagram", browsers[winner]!)).toMatchObject({ expectedAccountHandle: "expected.account" });
    expectScrubbed(hash);
  }, 30_000);

  it.each([
    { expectedAccountHandle: "Expected.Account" },
    { expectedAccountHandle: "@expected.account" },
    { expectedAccountHandle: "expected/account" },
    { handoffMode: "other" },
    { provider: "twitter" },
    { useCase: "comments" },
  ] as Array<Record<string, string>>)("rejects malformed delegated transaction context: %j", patch => {
    const hash = "dd".repeat(32);
    expect(() => sql(`set role service_role; ${createStatement(hash, delegatedPayload(patch))}`)).toThrow("Invalid OAuth transaction");
  });

  it("refuses delegated inspection and binding after initiating key revocation", () => {
    const hash = "de".repeat(32);
    create(hash, delegatedPayload(), false);
    sql("update public.api_keys set revoked_at=now()");
    expect(JSON.parse(sql(`set role service_role; ${delegatePendingStatement(hash)}`))).toBeNull();
    expect(JSON.parse(sql(`set role service_role; ${delegateBindStatement(hash)}`))).toBeNull();
    expect(sql(`select browser_hash is null and bound_at is null from public.provider_oauth_transactions where state_hash='${hash}'`)).toBe("t");
  });

  it.each([
    ["revoked", "update public.api_keys set revoked_at=now()"],
    ["fingerprint changed", `update public.api_keys set key_fingerprint='${"c".repeat(64)}'`],
    ["user ownership changed", `update public.api_keys set user_id='${otherUserId}'`],
    ["deleted", "delete from public.api_keys"],
  ])("owner %s after start cannot view or bind the handoff", (_label, mutation) => {
    const hash = "1a".repeat(32);
    create(hash, payload(), false);
    sql(mutation);
    expect(JSON.parse(sql(`set role service_role; ${pendingStatement(hash)}`))).toBeNull();
    expect(JSON.parse(sql(`set role service_role; ${bindStatement(hash)}`))).toBeNull();
    expect(consume(hash)).toBeNull();
    expect(sql(`select browser_hash is null and bound_at is null from public.provider_oauth_transactions where state_hash='${hash}'`)).toBe("t");
  });

  it.each([
    { ownerUserId: otherUserId }, { apiKeyRecordId: "missing-owner" }, { apiKeyFingerprint: "d".repeat(64) },
  ] as Array<Record<string, string>>)("creation rejects mismatched durable key ownership: %j", patch => {
    const hash = "2a".repeat(32);
    expect(() => sql(`set role service_role; ${createStatement(hash, payload(patch))}`)).toThrow("OAuth key owner cannot be verified");
    expect(sql("select count(*) from public.provider_oauth_transactions")).toBe("0");
  });

  it("a wrong provider cannot read or consume another provider's valid state", () => {
    const hash = "3".repeat(64);
    create(hash);
    expect(consume(hash, "meta")).toBeNull();
    expect(sql(`select payload is not null and consumed_at is null from public.provider_oauth_transactions where state_hash='${hash}'`)).toBe("t");
    expect(consume(hash, null)).toMatchObject({ provider: "twitter" });
    expectScrubbed(hash);
    expect(consume(hash)).toBeNull();
  });

  it("expired state never returns a verifier and is scrubbed on attempted consume", () => {
    const hash = "4".repeat(64);
    create(hash);
    sql(`update public.provider_oauth_transactions set expires_at=clock_timestamp()-interval '1 second' where state_hash='${hash}'`);
    expect(consume(hash)).toBeNull();
    expectScrubbed(hash);
  });

  it.each([
    ["revoked", "update public.api_keys set revoked_at=now()"],
    ["fingerprint changed", `update public.api_keys set key_fingerprint='${"c".repeat(64)}'`],
    ["deleted", "delete from public.api_keys"],
    ["user ownership changed", `update public.api_keys set user_id='${otherUserId}'`],
  ])("owner %s fails closed and clears state permanently", (_label, mutation) => {
    const hash = "5".repeat(64);
    create(hash);
    sql(mutation);
    expect(consume(hash)).toBeNull();
    expectScrubbed(hash);
    sql(`insert into public.api_keys(id,key_fingerprint,user_id) values ('synthetic-owner','${fingerprint}','${ownerUserId}') on conflict(id) do update set revoked_at=null,key_fingerprint=excluded.key_fingerprint,user_id=excluded.user_id`);
    expect(consume(hash)).toBeNull();
  });

  it("a committed consume with a lost response cannot be retried or recreated", () => {
    const hash = "6".repeat(64);
    create(hash);
    sql(`set role service_role; ${consumeStatement(hash)}`); // Deliberately discard the committed return value.
    expect(consume(hash)).toBeNull();
    expect(() => sql(`set role service_role; ${createStatement(hash)}`)).toThrow("duplicate key");
    expectScrubbed(hash);
  });

  it("new starts remove expired transaction material without deleting active state", () => {
    const expired = "7".repeat(64), active = "8".repeat(64), fresh = "9".repeat(64);
    create(expired); create(active);
    sql(`update public.provider_oauth_transactions set expires_at=now()-interval '1 second' where state_hash='${expired}'`);
    create(fresh);
    expect(sql(`select count(*) from public.provider_oauth_transactions where state_hash='${expired}'`)).toBe("0");
    expect(consume(active)).not.toBeNull();
    expect(consume(fresh)).not.toBeNull();
  });

  it.each(["//external.example", "/\\external.example", "/\n/external.example", "/\r/external.example", "/\t/external.example", "/\u007f/external.example"])("rejects an unsafe returnTo without storing state: %j", returnTo => {
    const hash = "a".repeat(64);
    expect(() => sql(`set role service_role; ${createStatement(hash, payload({ returnTo }))}`)).toThrow("Invalid OAuth transaction");
    expect(sql(`select count(*) from public.provider_oauth_transactions where state_hash='${hash}'`)).toBe("0");
  });

  it("keeps state and all RPCs private while permitting only service-role RPCs", () => {
    const hash = "b".repeat(64);
    create(hash);
    for (const role of ["anon", "authenticated"]) {
      for (const statement of [createStatement("c".repeat(64)), consumeStatement(hash), pendingStatement(hash), bindStatement(hash), "select public.provider_oauth_transactions_ready();"]) {
        expect(() => sql(`set role ${role}; ${statement}`)).toThrow("permission denied");
      }
    }
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const statement of [
        "select * from public.provider_oauth_transactions",
        `insert into public.provider_oauth_transactions(state_hash,provider,payload,expires_at) values ('${"d".repeat(64)}','twitter','{}',now())`,
        "update public.provider_oauth_transactions set payload='{}'",
        "delete from public.provider_oauth_transactions", "truncate public.provider_oauth_transactions",
      ]) expect(() => sql(`set role ${role}; ${statement}`)).toThrow("permission denied");
    }
    expect(sql("select relrowsecurity from pg_class where oid='public.provider_oauth_transactions'::regclass")).toBe("t");
    expect(sql("set role service_role; select public.provider_oauth_transactions_ready()")).toBe("t");
    expect(consume(hash)).toMatchObject({ provider: "twitter" });
    expectScrubbed(hash);
  });
});
