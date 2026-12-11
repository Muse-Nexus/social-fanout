import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import { installSyntheticLinkedInEpochModel } from '../src/lib/linkedin-erasure-epoch-rehearsal.js';
import { prepareLinkedInErasureRehearsal, executeLinkedInErasureRehearsal } from '../src/lib/linkedin-erasure-rehearsal.js';
// Explicit temporary local toolchain only. Never reads application PG URLs.
const bin = process.env.ERASURE_TEST_PG_BINDIR;
const driver = process.env.ERASURE_TEST_PG_DRIVER;
const enabled = !!bin && !!driver;
const env = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' };
const scope = { projectId: 'synthetic', userId: 'alice', keyRecordIds: ['key_a'] };
const a = '00000000-0000-0000-0000-000000000001', b = '00000000-0000-0000-0000-000000000002', other = '00000000-0000-0000-0000-000000000003';
let root = '', socket = '', Client: any, db: any;
const command = (name: string, args: string[]) => execFileSync(join(bin!,name),args,{env,stdio:'pipe',timeout:30000});
async function connect(database = 'linkedin_erasure_test') {
  const c = new Client({ host: socket, port: 55448, user: 'erasure_synthetic', database, password: '', connectionTimeoutMillis: 5000 });
  await c.connect(); return c;
}
describe.skipIf(!enabled)('LinkedIn erasure disposable PostgreSQL transaction rehearsal', () => {
  beforeAll(async () => {
    if (!bin!.startsWith('/tmp/') || !driver!.startsWith('/tmp/') || !driver!.endsWith('/pg/lib/index.js')) throw new Error('Temporary toolchain required');
    const imported = await import(pathToFileURL(driver!).href); Client = imported.default.Client;
    root = mkdtempSync(join(tmpdir(),'li-erasure-')); socket=join(root,'socket'); mkdirSync(socket);
    command('initdb',['-D',join(root,'data'),'-U','erasure_synthetic','-A','trust','--no-locale','-E','UTF8']);
    command('pg_ctl',['-D',join(root,'data'),'-l',join(root,'server.log'),'-o',`-k ${socket} -h '' -p 55448`,'-w','start']);
    const admin = await connect('postgres'); await admin.query('create database linkedin_erasure_test'); await admin.end();
    db = await connect();
  },30000);
  afterAll(async () => {
    if (db) await db.end();
    if (root) { try { if (existsSync(join(root,'data','postmaster.pid'))) command('pg_ctl',['-D',join(root,'data'),'-m','immediate','-w','stop']); } finally { rmSync(root,{recursive:true,force:true}); } }
  });
  beforeEach(async () => {
    await db.query(`drop schema if exists erasure_epoch_model cascade; drop schema public cascade; create schema public;
      create table api_keys(id text primary key,key_fingerprint text unique,user_id text);
      create table connections(id uuid primary key,api_key_id text,provider text,credentials jsonb);
      create table publish_jobs(id text primary key,api_key_id text,account_id text,platform text,provider text,original_request jsonb);
      create table published_posts(id uuid primary key,job_id text references publish_jobs(id) on delete cascade,account_id text,platform text,provider text);
      create table provider_oauth_transactions(state_hash text primary key,provider text,payload jsonb);
      create table publish_idempotency(idempotency_key text primary key,body jsonb);
      create table error_log(id uuid primary key,api_key_id text,provider text,payload jsonb);
      create table engagement_events(id uuid primary key,connection_id uuid references connections(id) on delete cascade,api_key_fingerprint text,provider text,platform text);
      create table strict_publish_keys(owner_id text,key_hash text,body_hash text,job_id text);
      create table instagram_messages_send_actions(id text primary key,connection_id uuid references connections(id) on delete cascade,engagement_event_id uuid references engagement_events(id) on delete cascade);
      insert into api_keys values('key_a',repeat('a',64),'alice'),('key_b',repeat('b',64),'bob');
      insert into connections values('${a}',repeat('a',64),'linkedin-pages','{"accessToken":"synthetic"}'),('${b}',repeat('b',64),'linkedin-pages','{}'),('${other}',repeat('a',64),'instagram','{}');
      insert into publish_jobs values('job_a','key_a','${a}','linkedin','linkedin-pages','{"connectionId":"${a}"}'),('job_b','key_b','${b}','linkedin','linkedin-pages','{"connectionId":"${b}"}'),('job_other','key_a','${other}','instagram','instagram','{"connectionId":"${other}"}');
      insert into published_posts values('${a}','job_a','${a}','linkedin','linkedin-pages'),('${b}','job_b','${b}','linkedin','linkedin-pages');
      insert into strict_publish_keys values('key_a',repeat('c',64),repeat('d',64),'job_a');`);
  });
  it('defaults to rollback and leaves every row intact', async () => {
    const plan = await prepareLinkedInErasureRehearsal(db,scope);
    expect(await executeLinkedInErasureRehearsal(db,plan)).toEqual({outcome:'rolled_back',deleted:3});
    expect((await db.query('select count(*)::int as n from connections')).rows[0].n).toBe(3);
  });
  it('commits only exact target data and preserves other owner, same-owner other platform, strict receipts', async () => {
    const protectedBefore = (await db.query('select * from strict_publish_keys')).rows;
    const plan = await prepareLinkedInErasureRehearsal(db,scope);
    expect(await executeLinkedInErasureRehearsal(db,plan,'commit')).toEqual({outcome:'committed',deleted:3});
    expect((await db.query('select id from connections order by id')).rows.map((r:any)=>r.id)).toEqual([b,other]);
    expect((await db.query('select id from publish_jobs order by id')).rows.map((r:any)=>r.id)).toEqual(['job_b','job_other']);
    expect((await db.query('select * from strict_publish_keys')).rows).toEqual(protectedBefore);
  });
  it('rejects a different database even on the same synthetic server', async () => {
    const wrong = await connect('postgres');
    try { await expect(prepareLinkedInErasureRehearsal(wrong,scope)).rejects.toMatchObject({code:'production_execution_disabled'}); } finally { await wrong.end(); }
  });
  it('rejects stale target revisions and unrelated writes after review', async () => {
    const plan=await prepareLinkedInErasureRehearsal(db,scope);
    await db.query(`update connections set credentials='{"new":"synthetic"}' where id=$1`,[a]);
    await expect(executeLinkedInErasureRehearsal(db,plan,'commit')).rejects.toMatchObject({code:'targets_changed'});
    const second=await prepareLinkedInErasureRehearsal(db,scope);
    await db.query(`update connections set credentials='{"other":"changed"}' where id=$1`,[other]);
    await expect(executeLinkedInErasureRehearsal(db,second,'commit')).rejects.toMatchObject({code:'data_changed'});
  });
  it('fails closed on schema drift', async () => {
    const plan=await prepareLinkedInErasureRehearsal(db,scope);
    await db.query('alter table connections add column surprise text');
    await expect(executeLinkedInErasureRehearsal(db,plan,'commit')).rejects.toMatchObject({code:'schema_changed'});
  });
  it('fails closed on privilege-only drift before deleting rows', async () => {
    const plan=await prepareLinkedInErasureRehearsal(db,scope);
    await db.query('grant select on connections to public');
    await expect(executeLinkedInErasureRehearsal(db,plan,'commit')).rejects.toMatchObject({code:'schema_changed'});
    expect((await db.query('select count(*)::int as n from connections')).rows[0].n).toBe(3);
  });
  it('rolls back an invalid execution mode instead of implicitly committing', async () => {
    const before=(await db.query('select * from publish_jobs order by id')).rows;
    const plan=await prepareLinkedInErasureRehearsal(db,scope);
    await expect(executeLinkedInErasureRehearsal(db,plan,'invalid' as 'commit')).rejects.toMatchObject({code:'invalid_mode'});
    expect((await db.query('select * from publish_jobs order by id')).rows).toEqual(before);
    expect((await db.query('select count(*)::int as n from connections')).rows[0].n).toBe(3);
  });
  it('blocks foreign-provider dependent rows before deleting anything', async () => {
    await db.query('insert into instagram_messages_send_actions values($1,$2,null)',['foreign',a]);
    await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'unapproved_dependent_row'});
    expect((await db.query('select count(*)::int as n from connections')).rows[0].n).toBe(3);
  });
  it('blocks contradictory engagement ownership and orphan history', async () => {
    await db.query(`insert into engagement_events values('${a}','${a}',repeat('b',64),'linkedin-pages','linkedin')`);
    await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'unapproved_dependent_row'});
    await db.query('delete from engagement_events');
    await db.query(`update publish_jobs set original_request='{}',account_id='missing' where id='job_a'`);
    await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'unresolved_provenance'});
  });
  it('rejects user triggers and rewrite rules rather than trust untracked effects', async () => {
    await db.query(`create function unexpected_delete_effect() returns trigger language plpgsql as $$ begin update strict_publish_keys set body_hash=repeat('e',64); return old; end $$;
      create trigger unexpected_effect after delete on connections for each row execute function unexpected_delete_effect();`);
    await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'unsupported_inheritance_trigger_or_rule'});
    await db.query('drop trigger unexpected_effect on connections');
    await db.query('create rule suppress_delete as on delete to connections do instead nothing');
    await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'unsupported_inheritance_trigger_or_rule'});
    expect((await db.query('select body_hash from strict_publish_keys')).rows[0].body_hash).toBe('d'.repeat(64));
  });
  it('rejects table inheritance and non-public dependent tables', async () => {
    await db.query('create table inherited_connections() inherits(connections)');
    await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'unsupported_inheritance_trigger_or_rule'});
    await db.query('drop table inherited_connections');
    await db.query('create schema private_test; create table private_test.dependent(id text,connection_id uuid references connections(id))');
    try { await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'unlocked_dependency'}); }
    finally { await db.query('drop schema private_test cascade'); }
  });
  it('blocks unapproved SET NULL side effects before mutation too', async () => {
    await db.query('alter table engagement_events drop constraint engagement_events_connection_id_fkey; alter table engagement_events add foreign key(connection_id) references connections(id) on delete set null');
    await db.query(`insert into engagement_events values('${a}','${a}',repeat('a',64),'instagram','instagram')`);
    await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'unapproved_dependent_row'});
  });
  it('serializes competing writer with bounded lock failure, without any deletion', async () => {
    const plan=await prepareLinkedInErasureRehearsal(db,scope), writer=await connect();
    try {
      await writer.query('begin'); await writer.query('lock table connections in row exclusive mode');
      await expect(executeLinkedInErasureRehearsal(db,plan,'commit')).rejects.toMatchObject({code:'transaction_failed_rolled_back'});
      expect((await db.query('select count(*)::int as n from connections')).rows[0].n).toBe(3);
    } finally { await writer.query('rollback'); await writer.end(); }
  });
  it('reports uncertain commit without retrying a write', async () => {
    const plan=await prepareLinkedInErasureRehearsal(db,scope); let commits=0;
    const wrapped={query: async (sql:string,params?:unknown[]) => {
      const result=await db.query(sql,params); if(sql==='commit'){commits++;throw new Error('synthetic transport loss');} return result;
    }};
    await expect(executeLinkedInErasureRehearsal(wrapped,plan,'commit')).rejects.toMatchObject({code:'commit_outcome_unknown_inspect_before_retry'});
    expect(commits).toBe(1); expect((await db.query('select count(*)::int as n from connections')).rows[0].n).toBe(2);
  });
  async function epochModel() {
    await installSyntheticLinkedInEpochModel(db);
    await db.query("insert into erasure_epoch_model.owners(owner_id) values('alice'),('bob')");
  }
  const acquire = async (owner: string, id: string, operation = 'publish') => db.query(
    "select erasure_epoch_model.acquire($1,$2,$3,now()+interval '1 day')", [owner,id,operation]);
  const dispatch = async (owner: string,id: string) => db.query('select erasure_epoch_model.dispatch($1,$2)',[owner,id]);
  const finish = async (owner: string,id: string,outcome = 'terminal_success') =>
    (await db.query('select erasure_epoch_model.finish($1,$2,$3,$4) as accepted',[owner,id,outcome,'synthetic payload'])).rows[0].accepted;
  it('epoch model blocks late completions, new OAuth, refresh, and queued work after fence', async () => {
    await epochModel(); await acquire('alice','inflight'); await dispatch('alice','inflight');
    await acquire('alice','queued');
    await db.query("select erasure_epoch_model.fence('alice','erasure')");
    for (const operation of ['oauth','refresh','publish','read','reconcile','webhook']) {
      await expect(acquire('alice','new-'+operation,operation)).rejects.toThrow('owner_fenced');
    }
    await expect(dispatch('alice','queued')).rejects.toThrow('dispatch_fenced');
    await expect(db.query("select erasure_epoch_model.seal('alice')")).rejects.toThrow('operations_unresolved');
    expect(await finish('alice','inflight')).toBe(false);
    await db.query("select erasure_epoch_model.seal('alice')");
    expect((await db.query('select * from erasure_epoch_model.payloads')).rows).toEqual([]);
    expect((await db.query("select epoch::text,phase from erasure_epoch_model.owners where owner_id='alice'")).rows[0]).toEqual({epoch:'1',phase:'sealed'});
    await expect(finish('alice','inflight')).rejects.toThrow('invalid_completion');
  });
  it('expired and unknown external operations never count as drained', async () => {
    await epochModel(); await acquire('alice','lost'); await dispatch('alice','lost');
    await db.query("update erasure_epoch_model.leases set expires_at=now()-interval '1 day' where id='lost'");
    expect(await finish('alice','lost','unknown')).toBe(false);
    await db.query("select erasure_epoch_model.fence('alice','erasure')");
    await expect(db.query("select erasure_epoch_model.seal('alice')")).rejects.toThrow('operations_unresolved');
    await expect(finish('alice','lost','timeout')).rejects.toThrow('invalid_outcome');
    expect((await db.query("select state from erasure_epoch_model.leases where id='lost'")).rows[0].state).toBe('unknown');
    expect(await finish('alice','lost','terminal_failure')).toBe(false);
    await db.query("select erasure_epoch_model.seal('alice')");
  });
  it('revocation fence preserves other owners, financial rows, and other-provider records', async () => {
    await epochModel();
    await db.query("create table customer_finances(owner_id text,amount int); insert into customer_finances values('alice',99),('bob',49)");
    const before=(await db.query('select * from customer_finances order by owner_id')).rows;
    const connectionsBefore=(await db.query('select * from connections order by id')).rows;
    await acquire('alice','a'); await dispatch('alice','a');
    await acquire('bob','b'); await dispatch('bob','b');
    await db.query("select erasure_epoch_model.fence('alice','revocation')");
    expect(await finish('alice','a')).toBe(false); expect(await finish('bob','b')).toBe(true);
    expect((await db.query('select owner_id from erasure_epoch_model.payloads')).rows).toEqual([{owner_id:'bob'}]);
    expect((await db.query('select * from customer_finances order by owner_id')).rows).toEqual(before);
    expect((await db.query('select * from connections order by id')).rows).toEqual(connectionsBefore);
    await expect(dispatch('alice','b')).rejects.toThrow();
  });
  it('replays immutable fence before restored leases can write or OAuth can restart', async () => {
    await epochModel(); await acquire('alice','old'); await dispatch('alice','old');
    // Simulates an older backup: state is still epoch0/active. Trusted external
    // ledger replay happens BEFORE workers restart, never after first writes.
    await db.query("select erasure_epoch_model.replay_fence('alice',1,'erasure')");
    expect(await finish('alice','old')).toBe(false);
    await expect(acquire('alice','oauth','oauth')).rejects.toThrow('owner_fenced');
    await expect(db.query("update erasure_epoch_model.events set reason='revocation'")).rejects.toThrow('immutable_fence_event');
    await expect(db.query('delete from erasure_epoch_model.events')).rejects.toThrow('immutable_fence_event');
    await expect(db.query('truncate erasure_epoch_model.events')).rejects.toThrow('immutable_fence_event');
    await expect(db.query("select erasure_epoch_model.replay_fence('alice',1,'revocation')")).rejects.toThrow('conflicting_fence');
    await db.query("select erasure_epoch_model.seal('alice')");
    expect((await db.query('select * from erasure_epoch_model.payloads')).rows).toEqual([]);
  });
  it('rolls back invalid fence reasons and refuses undeclared operations', async () => {
    await epochModel();
    await expect(db.query("select erasure_epoch_model.fence('alice','other')")).rejects.toThrow();
    expect((await db.query("select epoch::text,phase from erasure_epoch_model.owners where owner_id='alice'")).rows[0]).toEqual({epoch:'0',phase:'active'});
    await expect(acquire('alice','unknown','arbitrary')).rejects.toThrow();
    expect((await db.query('select * from erasure_epoch_model.leases')).rows).toEqual([]);
    await db.query("select erasure_epoch_model.replay_fence('alice',2,'erasure')");
    await expect(db.query("select erasure_epoch_model.replay_fence('alice',1,'erasure')")).rejects.toThrow('stale_restore_ledger');
    await expect(db.query("select erasure_epoch_model.replay_fence('alice',null,'erasure')")).rejects.toThrow('invalid_fence');
  });
  it('serializes dispatch and fence on the same owner, with no cross-owner lock', async () => {
    await epochModel(); await acquire('alice','pending'); const writer=await connect();
    try {
      await writer.query('begin');
      await writer.query("select erasure_epoch_model.fence('alice','erasure')");
      await db.query("set lock_timeout='300ms'");
      await expect(dispatch('alice','pending')).rejects.toThrow(/lock timeout/);
      await acquire('bob','other-owner'); await dispatch('bob','other-owner');
      expect(await finish('bob','other-owner')).toBe(true);
      await writer.query('commit');
      await expect(dispatch('alice','pending')).rejects.toThrow('dispatch_fenced');
    } finally { await db.query('reset lock_timeout'); await writer.query('rollback'); await writer.end(); }
  });

  it('requires finite future leases and rejects new dispatch after expiry without draining unknown work', async () => {
    await epochModel();
    for (const expiry of [null,'infinity','-infinity','2000-01-01T00:00:00Z']) {
      await expect(db.query("select erasure_epoch_model.acquire('alice','invalid','publish',$1)",[expiry])).rejects.toThrow('invalid_lease_expiry');
    }
    await acquire('alice','expired');
    await db.query("update erasure_epoch_model.leases set expires_at=now()-interval '1 day' where id='expired'");
    await expect(dispatch('alice','expired')).rejects.toThrow('lease_expired');
    await db.query("update erasure_epoch_model.leases set expires_at='infinity' where id='expired'");
    await expect(dispatch('alice','expired')).rejects.toThrow('lease_expired');
    expect((await db.query("select state from erasure_epoch_model.leases where id='expired'")).rows[0].state).toBe('acquired');
    await db.query("select erasure_epoch_model.fence('alice','erasure')");
    await db.query("select erasure_epoch_model.seal('alice')");
    expect((await db.query('select * from erasure_epoch_model.payloads')).rows).toEqual([]);
  });

});
