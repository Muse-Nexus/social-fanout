// Opt-in, destructive real-SQL proof: only a disposable loopback database named
// billing_test. BILLING_TEST_PG_URL=postgresql://127.0.0.1:55446/billing_test
// BILLING_TEST_PSQL=/path/to/psql npm test -- --retry=0 tests/billing-fulfillment-postgres.test.ts
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CheckoutBindingConflictError } from "../src/lib/api-key-store.js";
import { CHECKOUT_BINDING_CONFLICT_RAISES, createSupabaseApiKeyStore } from "../src/lib/supabase-api-key-store.js";

const databaseUrl = process.env.BILLING_TEST_PG_URL;
const psql = process.env.BILLING_TEST_PSQL ?? "psql";
const execute = promisify(execFile);
const environment = { PATH: process.env.PATH, LANG: "C", LC_ALL: "C" };
const owner = "00000000-0000-0000-0000-000000000001";
const other = "00000000-0000-0000-0000-000000000002";
const rpc = "fulfill_social_fanout_checkout_current";
// Applied in order: the later migration replaces the RPC with the same
// signature and lets a key whose billing is canceled be checked out again.
const migrations = [
  "supabase/migrations/20260907010000_current_stripe_checkout_fulfillment.sql",
  "supabase/migrations/20260925010000_rebind_canceled_checkout_key.sql",
];
const rollback = "supabase/rollback/20260925010000_rebind_canceled_checkout_key.sql";
function assertDisposable(value: string): void {
  let target: URL;
  try { target = new URL(value); } catch { throw new Error("Disposable loopback billing_test database required"); }
  if (!["postgres:", "postgresql:"].includes(target.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) || target.pathname !== "/billing_test" || target.search || target.hash) throw new Error("Disposable loopback billing_test database required without connection overrides");
}
function args(statement: string): string[] {
  assertDisposable(databaseUrl!);
  return [databaseUrl!, "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", statement];
}
function sql(statement: string): string {
  return execFileSync(psql, args(statement), { env: environment, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 }).trim();
}
async function concurrentSql(statement: string): Promise<string> {
  return (await execute(psql, args(statement), { env: environment, timeout: 30_000 })).stdout.trim();
}
const literal = (value: string | null) => value === null ? "null" : `'${value.replaceAll("'", "''")}'`;
type Input = { key: string; owner: string; session: string; plan: string; customer: string; subscription: string; updated: string; event: string | null; paid: string | null; currentStatus: string; currentPlan: string | null; grace: string | null };
const defaults: Input = { key: "key_fixture", owner, session: "cs_fixture", plan: "builder", customer: "cus_fixture", subscription: "sub_fixture", updated: "2026-09-06T12:00:00Z", event: "evt_fixture", paid: "2026-09-05T12:00:00Z", currentStatus: "active", currentPlan: "builder", grace: null };
function call(patch: Partial<Input> = {}): string {
  const p = { ...defaults, ...patch };
  return `select row_to_json(result)::text from public.${rpc}(${[p.key,p.owner,p.session,p.plan,p.customer,p.subscription,p.updated,p.event,p.paid,p.currentStatus,p.currentPlan,p.grace].map(literal).join(",")}) result;`;
}
function fulfill(patch: Partial<Input> = {}): {status: string; api_key_id: string} { return JSON.parse(sql(`set role service_role; ${call(patch)}`)); }
function billing(key = "key_fixture"): Record<string, unknown> { return JSON.parse(sql(`select billing from public.api_keys where id=${literal(key)}`)); }
// Runs one RPC call and returns its SQLSTATE and message instead of failing.
function raised(patch: Partial<Input>): { code: string; message: string } {
  const statement = call(patch).replace(/;$/, "");
  return JSON.parse(sql(`create function pg_temp.raised(statement text) returns text language plpgsql as $raised$
    begin execute statement; return null;
    exception when others then return json_build_object('code', sqlstate, 'message', sqlerrm)::text;
    end $raised$; select pg_temp.raised(${literal(statement)});`));
}
function receiptCount(): string { return sql("select count(*) from public.commercial_paid_entitlement_receipts"); }
function untouched(key = "key_fixture"): void { expect(billing(key)).toEqual({ plan: "free", status: "active", source: "manual", trialStartedAt: "2026-01-01", trialExpiresAt: "2026-01-08", graceUntil: "2099-01-01", custom: "preserved" }); }

describe("billing SQL harness target safety", () => {
  it.each(["postgresql://remote.example/billing_test", "postgresql://127.0.0.2/billing_test", "postgresql://localhost/postgres", "postgresql://127.0.0.1/billing_test?hostaddr=203.0.113.1", "postgresql://localhost/billing_test?service=production", "postgresql://localhost/billing_test#ignored", "https://localhost/billing_test", "invalid"])("rejects unsafe target %s before subprocess", (target) => { expect(() => assertDisposable(target)).toThrow("Disposable loopback billing_test"); });
  it.each(["postgresql://127.0.0.1:55446/billing_test", "postgresql://localhost/billing_test", "postgresql://[::1]/billing_test"])("allows exact isolated target %s", (target) => { expect(() => assertDisposable(target)).not.toThrow(); });
});

describe("billing SQL rollback", () => {
  it("reinstalls the exact 20260907010000 function, grants and comment", () => {
    const forward = readFileSync(migrations[0]!, "utf8");
    const body = forward.slice(forward.indexOf("create or replace function"));
    expect(body.length).toBeGreaterThan(1000);
    expect(readFileSync(rollback, "utf8")).toContain(`begin;\n${body}commit;\n`);
  });
});

describe("billing SQL refusal contract", () => {
  // The Supabase store types a fulfillment failure only for these exact
  // raises, so each must exist verbatim in the function it calls, and every
  // "already bound" raise there must be typed.
  it("raises every already-bound message the Supabase store types, and no others", () => {
    const current = readFileSync(migrations[1]!, "utf8");
    const legacy = readFileSync("supabase/migrations/20260812020000_checkout_fulfillment_integrity.sql", "utf8");
    const alreadyBound = (source: string) => [...source.matchAll(/raise exception '(Checkout API key is already bound[^']*)'/g)].map((match) => match[1]);
    expect(new Set([...alreadyBound(current), ...alreadyBound(legacy)])).toEqual(new Set(CHECKOUT_BINDING_CONFLICT_RAISES.keys()));
    expect(alreadyBound(current).sort()).toEqual(["Checkout API key is already bound to different paid billing", "Checkout API key is already bound to newer paid billing"]);
    expect(alreadyBound(legacy)).toEqual(["Checkout API key is already bound to a different paid session"]);
  });
});

describe.skipIf(!databaseUrl)("current Stripe fulfillment real isolated PostgreSQL", () => {
  beforeAll(() => {
    assertDisposable(databaseUrl!); expect(sql("select current_database()")).toBe("billing_test");
    sql(`drop schema public cascade; create schema public;
      create table public.api_keys(id text primary key,user_id uuid,revoked_at timestamptz,billing jsonb);
      do $$ begin
        if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
        if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
        if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
      end $$; grant usage on schema public to anon,authenticated,service_role;`);
    const integrity = readFileSync("supabase/migrations/20260812020000_checkout_fulfillment_integrity.sql", "utf8");
    const index = integrity.match(/create unique index if not exists api_keys_checkout_session_unique_idx[\s\S]*?;/)?.[0];
    expect(index).toBeDefined(); sql(index!);
    const receiptDdl = readFileSync("supabase/migrations/20260820220000_durable_paid_entitlement_receipts.sql", "utf8").split("create or replace function")[0]!;
    sql(receiptDdl); for (const migration of migrations) sql(readFileSync(migration, "utf8"));
  });
  beforeEach(() => {
    sql(`truncate public.commercial_paid_entitlement_receipts,public.api_keys;
      insert into public.api_keys(id,user_id,billing) values
      ('key_fixture','${owner}','{"plan":"free","status":"active","source":"manual","trialStartedAt":"2026-01-01","trialExpiresAt":"2026-01-08","graceUntil":"2099-01-01","custom":"preserved"}'),
      ('key_other','${other}','{"plan":"free","status":"active","source":"manual","trialStartedAt":"2026-01-01","trialExpiresAt":"2026-01-08","graceUntil":"2099-01-01","custom":"preserved"}');`);
  });

  it.each(["active", "trialing", "past_due", "unpaid", "canceled"])("initializes verified current %s atomically without reviving old trial/grace", (status) => {
    expect(fulfill({ currentStatus: status })).toMatchObject({ status: "fulfilled", api_key_id: "key_fixture" });
    expect(billing()).toMatchObject({ plan: "builder", status, source: "stripe", checkoutSessionId: "cs_fixture", custom: "preserved" });
    for (const key of ["trialStartedAt", "trialExpiresAt", "graceUntil"]) expect(billing()).not.toHaveProperty(key);
    expect(receiptCount()).toBe("1");
  });
  it("retains historical paid plan while current subscription plan differs", () => {
    fulfill({ plan: "pro", currentPlan: "builder", currentStatus: "canceled" });
    expect(billing()).toMatchObject({ plan: "builder", status: "canceled" });
    expect(sql("select plan from public.commercial_paid_entitlement_receipts")).toBe("pro");
    expect(fulfill({ plan: "pro", currentPlan: "pro", currentStatus: "active" }).status).toBe("already_fulfilled");
    expect(billing()).toMatchObject({ plan: "builder", status: "canceled" });
  });
  it("keeps current invoice grace exactly as supplied only for past_due", () => {
    fulfill({ currentStatus: "past_due", grace: "2026-09-10T00:00:00Z" });
    expect(Date.parse(String(billing().graceUntil))).toBe(Date.parse("2026-09-10T00:00:00Z"));
  });
  it("browser return does not fabricate signed payment evidence and later webhook repairs it", () => {
    expect(fulfill({ event: null, paid: null, currentStatus: "canceled" }).status).toBe("fulfilled");
    expect(receiptCount()).toBe("0");
    expect(fulfill().status).toBe("already_fulfilled"); expect(receiptCount()).toBe("1");
    expect(billing().status).toBe("canceled");
  });
  it("twenty concurrent signed deliveries yield one fulfillment and one immutable receipt", async () => {
    const results = await Promise.all(Array.from({length:20}, () => concurrentSql(`set role service_role; ${call()}`)));
    expect(results.map((r) => JSON.parse(r).status).filter((status) => status === "fulfilled")).toHaveLength(1);
    expect(results.map((r) => JSON.parse(r).status).filter((status) => status === "already_fulfilled")).toHaveLength(19);
    expect(receiptCount()).toBe("1"); expect(billing().checkoutSessionId).toBe("cs_fixture");
  }, 30_000);
  it("competing owners cannot assign one checkout to two keys", async () => {
    const results = await Promise.allSettled([concurrentSql(`set role service_role; ${call()}`), concurrentSql(`set role service_role; ${call({key:"key_other",owner:other})}`)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(sql("select count(*) from public.api_keys where billing->>'checkoutSessionId'='cs_fixture'")).toBe("1"); expect(receiptCount()).toBe("1");
  });
  it("duplicate old checkout cannot undo newer cancellation, plan or reconciliation version", () => {
    fulfill();
    sql(`update public.api_keys set billing=billing||'{"status":"canceled","plan":"starter","stripeReconciliationVersion":"newer-fixture"}' where id='key_fixture'`);
    const prior = billing(); expect(fulfill().status).toBe("already_fulfilled"); expect(billing()).toEqual(prior); expect(receiptCount()).toBe("1");
  });
  it.each([{owner:other},{key:"missing"}])("rejects wrong owner or absent key %j", (patch) => {
    expect(() => fulfill(patch)).toThrow(); untouched(); expect(receiptCount()).toBe("0");
  });
  it("rejects revoked first fulfillment, permits signed exact repair after revocation, never unrevokes", () => {
    sql("update public.api_keys set revoked_at=now() where id='key_fixture'");
    expect(() => fulfill()).toThrow(); untouched(); expect(receiptCount()).toBe("0");
    sql("update public.api_keys set revoked_at=null where id='key_fixture'");
    fulfill({event:null,paid:null,currentStatus:"canceled"});
    sql("update public.api_keys set revoked_at=now() where id='key_fixture'");
    expect(() => fulfill({event:null,paid:null})).toThrow();
    expect(fulfill().status).toBe("already_fulfilled"); expect(receiptCount()).toBe("1");
    expect(sql("select revoked_at is not null and billing->>'status'='canceled' from public.api_keys where id='key_fixture'")).toBe("t");
  });
  it.each([{customer:"cus_wrong"},{subscription:"sub_wrong"},{session:"cs_other"}])("never replaces an established identity %j", (patch) => {
    fulfill(); const prior = billing(); expect(() => fulfill(patch)).toThrow(); expect(billing()).toEqual(prior); expect(receiptCount()).toBe("1");
  });
  const resubscribe = { session: "cs_resubscribe", customer: "cus_resubscribe", subscription: "sub_resubscribe", event: "evt_resubscribe", paid: "2026-09-20T12:00:00Z" };
  it("rebinds a key whose Stripe billing is canceled to a new checkout, keeping both receipts", () => {
    fulfill({ plan: "pro", currentPlan: "pro" });
    sql(`update public.api_keys set billing=billing||'{"status":"canceled","stripeReconciliationVersion":"canceled-fixture"}' where id='key_fixture'`);
    expect(fulfill(resubscribe)).toMatchObject({ status: "fulfilled", api_key_id: "key_fixture" });
    expect(billing()).toMatchObject({ plan: "builder", status: "active", source: "stripe", checkoutSessionId: "cs_resubscribe", stripeCustomerId: "cus_resubscribe", stripeSubscriptionId: "sub_resubscribe", custom: "preserved" });
    expect(receiptCount()).toBe("2");
    // The old checkout's exact replay cannot take the key back from live billing.
    const rebound = billing();
    expect(() => fulfill({ plan: "pro", currentPlan: "pro" })).toThrow();
    expect(billing()).toEqual(rebound); expect(receiptCount()).toBe("2");
  });
  it.each(["active", "trialing", "past_due", "unpaid"])("never rebinds live %s billing to another checkout", (status) => {
    fulfill({ currentStatus: status });
    const prior = billing();
    expect(() => fulfill(resubscribe)).toThrow(); expect(billing()).toEqual(prior); expect(receiptCount()).toBe("1");
  });
  it("never rebinds a revoked canceled key", () => {
    fulfill({ currentStatus: "canceled" });
    sql("update public.api_keys set revoked_at=now() where id='key_fixture'");
    const prior = billing();
    expect(() => fulfill(resubscribe)).toThrow(); expect(billing()).toEqual(prior); expect(receiptCount()).toBe("1");
  });
  const cancelStored = (updatedAt: string) => sql(`update public.api_keys set billing=billing||'{"status":"canceled","updatedAt":"${updatedAt}"}' where id='key_fixture'`);
  it("never rebinds a canceled key back to an older checkout whose subscription also ended", () => {
    // Key K: session A (the defaults) bound from the browser return, whose
    // signed receipt never arrived; A canceled; K rebound to B; B canceled.
    expect(fulfill({ event: null, paid: null }).status).toBe("fulfilled"); expect(receiptCount()).toBe("0");
    cancelStored("2026-09-10T00:00:00Z");
    expect(fulfill(resubscribe).status).toBe("fulfilled"); expect(receiptCount()).toBe("1");
    cancelStored("2026-09-21T00:00:00Z");
    const rebound = billing();
    expect(rebound).toMatchObject({ status: "canceled", checkoutSessionId: "cs_resubscribe", stripeSubscriptionId: "sub_resubscribe" });
    // Signed and browser replays of A, and a never-bound session that is
    // already canceled: nothing live to bind, so no billing change or receipt.
    for (const replay of [
      { currentStatus: "canceled" },
      { currentStatus: "canceled", event: null, paid: null },
      { session: "cs_late", customer: "cus_late", subscription: "sub_late", event: "evt_late", paid: "2026-09-22T00:00:00Z", currentStatus: "canceled" },
    ]) {
      expect(fulfill(replay)).toMatchObject({ status: "already_fulfilled", api_key_id: "key_fixture" });
      expect(billing()).toEqual(rebound); expect(receiptCount()).toBe("1");
    }
  });
  it("refuses a signed live checkout paid before the canceled key's billing changed and rebinds a newer one", () => {
    fulfill(); cancelStored("2026-09-15T00:00:00Z");
    const prior = billing();
    expect(() => fulfill({ ...resubscribe, paid: "2026-09-14T23:59:59Z" })).toThrow(/already bound to newer paid billing/);
    expect(billing()).toEqual(prior); expect(receiptCount()).toBe("1");
    expect(fulfill({ ...resubscribe, paid: "2026-09-15T00:00:01Z" }).status).toBe("fulfilled");
    expect(billing()).toMatchObject({ status: "active", checkoutSessionId: "cs_resubscribe" }); expect(receiptCount()).toBe("2");
  });
  it.each([
    ["absent", "(billing-'updatedAt')"],
    ["unreadable", `billing||'{"updatedAt":"not a timestamp"}'`],
  ])("skips the payment-age check when stored updatedAt is %s", (_name, expression) => {
    fulfill();
    sql(`update public.api_keys set billing=${expression}||'{"status":"canceled"}' where id='key_fixture'`);
    expect(fulfill({ ...resubscribe, paid: "2026-09-01T00:00:00Z" }).status).toBe("fulfilled");
    expect(billing()).toMatchObject({ status: "active", checkoutSessionId: "cs_resubscribe" }); expect(receiptCount()).toBe("2");
  });
  it("raises the exact P0001 refusals that the Supabase store types, changing nothing", async () => {
    fulfill(); const live = billing();
    const other = raised(resubscribe);
    expect(other).toEqual({ code: "P0001", message: "Checkout API key is already bound to different paid billing" });
    expect(billing()).toEqual(live); expect(receiptCount()).toBe("1");
    // The superseded input: a session whose own subscription ended, replayed
    // while the key is live elsewhere, is refused rather than acknowledged.
    expect(raised({ ...resubscribe, currentStatus: "canceled" })).toEqual({ code: "P0001", message: "Checkout API key is already bound to different paid billing" });
    expect(billing()).toEqual(live); expect(receiptCount()).toBe("1");
    cancelStored("2026-09-15T00:00:00Z"); const canceled = billing();
    const newer = raised({ ...resubscribe, paid: "2026-09-14T23:59:59Z" });
    expect(newer).toEqual({ code: "P0001", message: "Checkout API key is already bound to newer paid billing" });
    expect(billing()).toEqual(canceled); expect(receiptCount()).toBe("1");
    // PostgREST returns a P0001 raise as HTTP 400 with this body.
    for (const [raise, reason] of [[other, "bound_to_other_session"], [newer, "bound_to_newer_billing"]] as const) {
      const store = createSupabaseApiKeyStore({ url: "https://offline.supabase.invalid", serviceRoleKey: "offline_fixture_only",
        fetchImpl: async () => new Response(JSON.stringify({ ...raise, details: null, hint: null }), { status: 400 }) });
      const error = await store.fulfillStripeCheckout({ apiKeyId: "key_fixture", userId: owner, checkoutSessionId: resubscribe.session, plan: "builder",
        stripeCustomerId: resubscribe.customer, stripeSubscriptionId: resubscribe.subscription, currentBilling: { status: "active", plan: "builder" } }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(CheckoutBindingConflictError);
      expect((error as CheckoutBindingConflictError).reason).toBe(reason);
    }
  });
  it("does not repair receipt after owner or billing-source replacement", () => {
    fulfill({event:null,paid:null});
    sql(`update public.api_keys set user_id='${other}' where id='key_fixture'`);
    expect(() => fulfill()).toThrow(); expect(receiptCount()).toBe("0");
    sql(`update public.api_keys set user_id='${owner}',billing=billing||'{"source":"manual"}' where id='key_fixture'`);
    expect(() => fulfill()).toThrow(); expect(receiptCount()).toBe("0");
  });
  it.each([{event:"evt_other"},{paid:"2026-09-04T12:00:00Z"},{plan:"pro"}])("rejects conflicting immutable receipt %j without changing billing", (patch) => {
    fulfill(); const prior = billing(); expect(() => fulfill(patch)).toThrow(); expect(billing()).toEqual(prior); expect(receiptCount()).toBe("1");
  });
  it("rolls back first billing change if receipt insertion conflicts with another checkout", () => {
    fulfill();
    expect(() => fulfill({key:"key_other",owner:other,session:"cs_other",subscription:"sub_other"})).toThrow();
    untouched("key_other"); expect(receiptCount()).toBe("1");
  });
  it.each([
    {currentStatus:"unknown"},{currentPlan:"free"},{plan:"free"},{customer:""},{subscription:""},{session:""},
    {event:null},{paid:null},{paid:"infinity"},{paid:"1970-01-01T00:00:00Z"},{updated:"infinity"},
    {grace:"infinity",currentStatus:"past_due"},{grace:"2026-09-10T00:00:00Z"},
  ])("invalid authority/receipt/current-state input is atomic %j", (patch) => {
    expect(() => fulfill(patch)).toThrow(); untouched(); expect(receiptCount()).toBe("0");
  });
  it.each(["anon","authenticated"])("denies %s execution and private rows", (role) => {
    expect(() => sql(`set role ${role}; ${call()}`)).toThrow();
    expect(() => sql(`set role ${role}; select * from public.commercial_paid_entitlement_receipts`)).toThrow();
    untouched(); expect(receiptCount()).toBe("0");
  });
  it("grants service execution and receipt read only, with no public execution", () => {
    const signature = `${rpc}(text,uuid,text,text,text,text,timestamptz,text,timestamptz,text,text,timestamptz)`;
    expect(sql(`select has_function_privilege('service_role','public.${signature}','EXECUTE') and not has_function_privilege('anon','public.${signature}','EXECUTE') and not has_function_privilege('authenticated','public.${signature}','EXECUTE')`)).toBe("t");
    expect(sql(`select bool_and(prosecdef and proconfig @> array['search_path=public, pg_temp']) from pg_proc where oid='public.${signature}'::regprocedure`)).toBe("t");
    expect(sql(`select not exists(select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a where p.oid='public.${signature}'::regprocedure and a.grantee=0)`)).toBe("t");
    fulfill(); expect(sql("set role service_role; select count(*) from public.commercial_paid_entitlement_receipts")).toBe("1");
    expect(() => sql("set role service_role; delete from public.commercial_paid_entitlement_receipts")).toThrow();
    expect(() => sql("set role service_role; update public.commercial_paid_entitlement_receipts set plan='pro'")).toThrow();
  });
  it("rollback reinstates the 20260907 refusal with the same grants, and the forward migration reapplies", () => {
    const signature = `public.${rpc}(text,uuid,text,text,text,text,timestamptz,text,timestamptz,text,text,timestamptz)`;
    const grants = `select has_function_privilege('service_role','${signature}','EXECUTE') and not has_function_privilege('anon','${signature}','EXECUTE') and not has_function_privilege('authenticated','${signature}','EXECUTE')`;
    try {
      sql(readFileSync(rollback, "utf8"));
      expect(sql(grants)).toBe("t");
      fulfill(); cancelStored("2026-09-10T00:00:00Z");
      const prior = billing();
      expect(() => fulfill(resubscribe)).toThrow(/already bound to different paid billing/);
      expect(billing()).toEqual(prior); expect(receiptCount()).toBe("1");
    } finally {
      sql(readFileSync(migrations[1]!, "utf8"));
    }
    expect(sql(grants)).toBe("t");
    expect(fulfill(resubscribe).status).toBe("fulfilled");
  });
});
