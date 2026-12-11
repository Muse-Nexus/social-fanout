// Opt-in real database proof. Only a disposable loopback DB with this exact name is allowed.
// STRICT_TEST_PG_URL=postgresql://localhost:55439/strict_publish_test npm test
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
const url = process.env.STRICT_TEST_PG_URL;
const psql = process.env.STRICT_TEST_PSQL ?? "psql";
const exec = promisify(execFile);
let connectionVersion = "2026-09-06T00:00:00Z";
function sql(statement: string): string { return execFileSync(psql,[url!,"-X","-qAt","-v","ON_ERROR_STOP=1","-c",statement],{ encoding:"utf8",stdio:["pipe","pipe","pipe"] }).trim(); }
async function concurrentSql(statement: string): Promise<string> { return (await exec(psql,[url!,"-X","-qAt","-v","ON_ERROR_STOP=1","-c",statement])).stdout.trim(); }
function claim(key: string, jobId: string, owner="test-owner", body="b".repeat(64)): string {
  return `select public.claim_strict_publish('${owner}','${key}','${body}','${jobId}', '{"accountId":"00000000-0000-0000-0000-000000000001","connectionId":"00000000-0000-0000-0000-000000000001","platform":"linkedin","text":"Synthetic","mediaUrls":[],"provider":"linkedin"}'::jsonb, 'test-fingerprint', '${connectionVersion}', '{}'::jsonb);`;
}
describe.skipIf(!url)("strict-v1 real isolated PostgreSQL", () => {
  beforeAll(() => {
    const target = new URL(url!);
    if (!["127.0.0.1","localhost"].includes(target.hostname) || target.pathname !== "/strict_publish_test") throw new Error("Only disposable loopback strict_publish_test DB is permitted");
    sql(`drop schema public cascade; create schema public; create table public.api_keys(id text primary key, revoked_at timestamptz, key_fingerprint text);
      insert into public.api_keys(id,key_fingerprint) values ('test-owner','test-fingerprint'),('other-owner','test-fingerprint');
      do $$ begin if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
      if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
      if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if; end $$;
      grant usage on schema public to anon,authenticated,service_role;`);
    for (const migration of ["20260505000000_runtime_persistence.sql","20260619130000_publish_replay.sql","20260530000000_publish_jobs_api_key.sql","20260506000000_connections.sql","20260906010000_strict_publish_claim.sql","20261021074532_reviewed_social_targets.sql"]) sql(readFileSync(`supabase/migrations/${migration}`,"utf8"));
    sql("insert into public.connections(id,api_key_id,provider,handle,credentials,updated_at) values('00000000-0000-0000-0000-000000000001','test-fingerprint','linkedin','synthetic','{}','2026-09-06T00:00:00Z')");
  });
  it("20 independent clients create exactly one durable binding and native job", async () => {
    const key = "1".repeat(64);
    const rows = (await Promise.all(Array.from({length:20},(_,i) => concurrentSql(claim(key,`concurrent-${i}`))))).map((v) => JSON.parse(v));
    expect(rows.filter((v) => v.claimed)).toHaveLength(1);
    expect(new Set(rows.map((v) => v.job_id)).size).toBe(1);
    expect(sql("select count(*) from public.publish_jobs;")).toBe("1");
    expect(rows[0].job).toMatchObject({ strict_publish:true, original_request:null, status:"action_required", error_message:"strict_outcome_unknown" });
  });
  it("binds body and owner independently and cannot reclaim a stale or response-lost claim", () => {
    const key="2".repeat(64); sql(claim(key,"lost-response")); // caller discards committed receipt
    sql("update public.publish_jobs set updated_at='2000-01-01' where id='lost-response'");
    const repeat = JSON.parse(sql(claim(key,"must-not-exist","test-owner","c".repeat(64))));
    expect(repeat).toMatchObject({ claimed:false,job_id:"lost-response",body_hash:"b".repeat(64) });
    expect(JSON.parse(sql(claim(key,"different-owner","other-owner"))).claimed).toBe(true);
    expect(sql("select count(*) from public.publish_jobs where id='must-not-exist'")).toBe("0");
  });
  it("rolls back the ledger when native job insert fails and keeps tombstones after content deletion", () => {
    const key="3".repeat(64);
    expect(() => sql(claim(key,"foreign-key-failure","missing-owner"))).toThrow();
    expect(sql(`select count(*) from public.strict_publish_keys where key_hash='${key}'`)).toBe("0");
    sql(claim(key,"deleted-job")); sql("delete from public.publish_jobs where id='deleted-job'");
    expect(JSON.parse(sql(claim(key,"must-not-recreate")))).toMatchObject({ claimed:false,job_id:"deleted-job",job:null });
  });
  it("refuses key revocation, ownership/version changes and credential retargeting before authorization", () => {
    const key="7".repeat(64);
    sql("update public.api_keys set revoked_at=now() where id='test-owner'");
    expect(() => sql(claim(key,"revoked-key"))).toThrow();
    sql("update public.api_keys set revoked_at=null where id='test-owner'");
    for (const patch of ["api_key_id='other-fingerprint'", "status='revoked'", "updated_at='2030-01-01'", `credentials='{"memberId":"changed"}'::jsonb`]) {
      sql(`update public.connections set ${patch}`);
      expect(() => sql(claim(key,"changed-target"))).toThrow();
      sql("update public.connections set api_key_id='test-fingerprint',status='active',updated_at='2026-09-06T00:00:00Z',credentials='{}'");
      connectionVersion = sql("select updated_at from public.connections");
    }
    expect(sql(`select count(*) from public.strict_publish_keys where key_hash='${key}'`)).toBe("0");
  });
  it("advances the visible version even when a credential update supplies the old timestamp", () => {
    const previous=connectionVersion;
    sql(`update public.connections set credentials='{"memberId":"changed"}',updated_at='${previous}'`);
    expect(sql(`select updated_at > '${previous}'::timestamptz from public.connections`)).toBe("t");
    expect(() => sql(claim("8".repeat(64),"stale-reviewed-target"))).toThrow();
    sql("update public.connections set credentials='{}'");
    connectionVersion=sql("select updated_at from public.connections");
  });
  it("database fences reject schedule, replay and immutable target changes", () => {
    for (const patch of ["status='scheduled'","original_request='{}'::jsonb","retry_count=1","strict_publish=false","account_id='other'","provider='other'"])
      expect(() => sql(`update public.publish_jobs set ${patch} where id='lost-response'`)).toThrow();
    sql("update public.publish_jobs set status='published',provider_post_id='synthetic-receipt',error_message=null where id='lost-response'");
    expect(JSON.parse(sql(claim("2".repeat(64),"no-redispatch"))).job.status).toBe("published");
  });
  it("permits an explicit reviewed Pinterest child without retaining replay data", () => {
    sql("insert into public.connections(id,api_key_id,provider,handle,credentials) values('00000000-0000-0000-0000-000000000002','test-fingerprint','pinterest','Synthetic Board','{}')");
    const version=sql("select updated_at from public.connections where id='00000000-0000-0000-0000-000000000002'");
    const result=JSON.parse(sql(`select public.claim_strict_publish('test-owner','${"9".repeat(64)}','${"a".repeat(64)}','reviewed-pin',
      '{"accountId":"00000000-0000-0000-0000-000000000002","connectionId":"00000000-0000-0000-0000-000000000002","platform":"pinterest","text":"Reviewed description","subject":"Reviewed title","pageId":"123","reviewedTarget":{"kind":"board","id":"123"},"mediaUrls":["https://art.example.com/a.jpg"],"provider":"pinterest"}',
      'test-fingerprint','${version}','{}');`));
    expect(result.claimed).toBe(true);expect(result.job).toMatchObject({strict_publish:true,platform:"pinterest",original_request:null,status:"action_required"});
    expect(() => sql("update public.publish_jobs set retry_count=1 where id='reviewed-pin'")).toThrow();
  });
  it("restricts claim RPC and ledger to server role and safely disables claims on rollback", () => {
    expect(() => sql(`set role anon; ${claim("4".repeat(64),"anon-job")}`)).toThrow();
    expect(() => sql("set role authenticated; select * from public.strict_publish_keys")).toThrow();
    expect(() => sql("set role service_role; delete from public.strict_publish_keys")).toThrow();
    expect(JSON.parse(sql(`set role service_role; ${claim("5".repeat(64),"service-job")}`)).claimed).toBe(true);
    sql(readFileSync("supabase/rollback/20260906010000_strict_publish_claim.sql","utf8"));
    expect(() => sql(`set role service_role; ${claim("6".repeat(64),"disabled-job")}`)).toThrow();
    expect(sql("set role service_role; select count(*) from public.strict_publish_keys")).not.toBe("0");
    sql(readFileSync("supabase/migrations/20260906010000_strict_publish_claim.sql","utf8"));
  });
});
