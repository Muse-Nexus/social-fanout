import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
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
  const c = new Client({ host: socket, port: 55449, user: 'erasure_synthetic', database, password: '', connectionTimeoutMillis: 5000 });
  await c.connect(); return c;
}
describe.skipIf(!enabled)('LinkedIn selected Page reconnect PostgreSQL locks and ACL', () => {
  beforeAll(async () => {
    if (!bin!.startsWith('/tmp/') || !driver!.startsWith('/tmp/') || !driver!.endsWith('/pg/lib/index.js')) throw new Error('Temporary toolchain required');
    const imported = await import(pathToFileURL(driver!).href); Client = imported.default.Client;
    root = mkdtempSync(join(tmpdir(),'li-erasure-')); socket=join(root,'socket'); mkdirSync(socket);
    command('initdb',['-D',join(root,'data'),'-U','erasure_synthetic','-A','trust','--no-locale','-E','UTF8']);
    command('pg_ctl',['-D',join(root,'data'),'-l',join(root,'server.log'),'-o',`-k ${socket} -h '' -p 55449`,'-w','start']);
    const admin = await connect('postgres'); await admin.query('create database linkedin_erasure_test'); await admin.end();
    db = await connect();
  },30000);
  afterAll(async () => {
    if (db) await db.end();
    if (root) { try { if (existsSync(join(root,'data','postmaster.pid'))) command('pg_ctl',['-D',join(root,'data'),'-m','immediate','-w','stop']); } finally { rmSync(root,{recursive:true,force:true}); } }
  });
  const owner='10000000-0000-0000-0000-000000000001';
  const originalScope='rw_organization_admin w_organization_social';
  const credentials={accountType:'organization',organizationId:'123',organizationUrn:'urn:li:organization:123',accessToken:'synthetic_new',scope:originalScope+' r_organization_social r_organization_social_feed'};
  let version:string;
  const args=()=>[a,'key_a',owner,'fp_a',version,'123',JSON.stringify(credentials)];
  const call=(client=db,parameters=args())=>client.query('select public.complete_linkedin_review_reconnect($1,$2,$3,$4,$5,$6,$7) as result',parameters);
  beforeEach(async()=>{
    await db.query(`drop schema public cascade;create schema public;
      do $$ begin if not exists(select from pg_roles where rolname='service_role')then create role service_role;create role anon;create role authenticated;end if;end $$;
      grant usage on schema public to anon,authenticated,service_role;
      create table api_keys(id text primary key,user_id uuid,key_fingerprint text,revoked_at timestamptz);
      create table connections(id uuid primary key,api_key_id text,provider text,status text,credentials jsonb,updated_at timestamptz,handle text,created_at timestamptz);
      insert into api_keys values('key_a','${owner}','fp_a',null);
      insert into connections values('${a}','fp_a','linkedin-pages','active','{"accountType":"organization","organizationId":"123","scope":"${originalScope}","accessToken":"synthetic_old"}','2026-11-01 00:00:00.000001+00','Owned Page',now()),('${b}','fp_other','linkedin-pages','active','{}',now(),'Other owner',now());
      create function public.advance_connection_version() returns trigger language plpgsql as $$ begin new.updated_at:=greatest(clock_timestamp(),old.updated_at+interval '1 microsecond');return new;end $$;
      create trigger advance_connection_version before update on public.connections for each row execute function public.advance_connection_version();`);
    await db.query(readFileSync(new URL('../supabase/migrations/20261101114437_linkedin_review_reconnect.sql',import.meta.url),'utf8'));
    version=(await db.query('select updated_at::text as value from connections where id=$1',[a])).rows[0].value;
  });
  const capture=(client=db)=>client.query('select public.capture_linkedin_review_reconnect($1,$2,$3,$4) as result',[a,'key_a',owner,'fp_a']);
  it('captures an atomic scope/version snapshot without token values during concurrent update',async()=>{
    const old=(await capture()).rows[0].result;
    expect(old.existingScopes).toEqual(originalScope.split(' '));expect(JSON.stringify(old)).not.toContain('synthetic_old');
    const writer=await connect();try {
      await writer.query('begin');await writer.query("update connections set credentials=credentials||jsonb_build_object('scope',$1::text) where id=$2",[originalScope+' r_organization_social',a]);
      const during=(await capture()).rows[0].result;expect(during).toEqual(old);
      await writer.query('commit');const after=(await capture()).rows[0].result;
      expect(after.connectionVersion).not.toBe(old.connectionVersion);expect(after.existingScopes).toContain('r_organization_social');
      expect((await call()).rows[0].result).toBeNull();
    }finally {await writer.query('rollback');await writer.end();}
  });
  it('capture requires active exact owner/key/Page and no public execution',async()=>{
    const c=await connect();try {await c.query('set role anon');await expect(capture(c)).rejects.toThrow(/permission denied/);}finally{await c.end();}
    await db.query('update api_keys set revoked_at=now()');expect((await capture()).rows[0].result).toBeNull();
  });
  it('rejects a direct service-role request for an ownerless legacy key',async()=>{
    await db.query('update api_keys set user_id=null');
    const parameters:any[]=args();parameters[2]=null;
    expect((await call(db,parameters)).rows[0].result).toBeNull();
    expect((await db.query('select credentials from connections where id=$1',[a])).rows[0].credentials.accessToken).toBe('synthetic_old');
  });
  it('rejects null or empty supplied fingerprint even for a matching legacy row',async()=>{
    for(const value of [null,'']){
      await db.query('update api_keys set key_fingerprint=$1',[value]);
      const parameters:any[]=args();parameters[3]=value;
      expect((await call(db,parameters)).rows[0].result).toBeNull();
    }
  });
  it('rotates only target credentials, preserves other owner and returns no secrets',async()=>{
    const before=(await db.query('select * from connections where id=$1',[b])).rows[0];
    const result=(await call()).rows[0].result;
    expect(result.id).toBe(a);expect(result.credentials).toBeUndefined();expect(JSON.stringify(result)).not.toContain('synthetic_');
    expect((await db.query('select * from connections where id=$1',[b])).rows[0]).toEqual(before);
    expect((await db.query('select credentials from connections where id=$1',[a])).rows[0].credentials.accessToken).toBe('synthetic_new');
    expect((await call()).rows[0].result).toBeNull(); // captured version is one-use
  });
  for(const mutation of ["update api_keys set revoked_at=now()","update api_keys set user_id='10000000-0000-0000-0000-000000000002'","update connections set status='revoked' where id='"+a+"'","update connections set credentials=credentials||'{\"organizationId\":\"999\"}' where id='"+a+"'"])it('rejects current authority/version mutation '+mutation,async()=>{
    await db.query(mutation);expect((await call()).rows[0].result).toBeNull();
  });
  it('denies public, anon and authenticated execution, permits only service role',async()=>{
    for(const role of ['anon','authenticated']) {
      const client=await connect();try {await client.query('set role '+role);await expect(call(client)).rejects.toThrow(/permission denied/);}finally{await client.end();}
    }
    const client=await connect();try {await client.query('set role service_role');expect((await call(client)).rows[0].result.id).toBe(a);}finally{await client.end();}
    const rights=await db.query("select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a where p.proname='complete_linkedin_review_reconnect' and a.grantee=0 and a.privilege_type='EXECUTE'");expect(rights.rows).toHaveLength(0);
  });
  it('waits behind non-key revocation update and then rejects, not KEY SHARE compatible',async()=>{
    const blocker=await connect(),caller=await connect();
    try {await blocker.query('begin');await blocker.query('update api_keys set revoked_at=now() where id=$1',['key_a']);
      let settled=false;const pending=call(caller).then((v:any)=>{settled=true;return v;});
      await new Promise(r=>setTimeout(r,100));expect(settled).toBe(false);
      await blocker.query('commit');expect((await pending).rows[0].result).toBeNull();
    }finally{await blocker.query('rollback');await blocker.end();await caller.end();}
  });
  it('concurrent connection edit invalidates captured version after lock wait',async()=>{
    const blocker=await connect(),caller=await connect();
    try {await blocker.query('begin');await blocker.query("update connections set handle='Changed' where id=$1",[a]);
      let settled=false;const pending=call(caller).then((v:any)=>{settled=true;return v;});await new Promise(r=>setTimeout(r,100));expect(settled).toBe(false);
      await blocker.query('commit');expect((await pending).rows[0].result).toBeNull();
    }finally{await blocker.query('rollback');await blocker.end();await caller.end();}
  });
  it('rejects extra grants and wrong target credentials',async()=>{
    for(const patch of [{scope:credentials.scope+' email'},{organizationId:'999'},{organizationUrn:'urn:li:organization:999'},{accessToken:''}]){
      const parameters=args();parameters[6]=JSON.stringify({...credentials,...patch});expect((await call(db,parameters)).rows[0].result).toBeNull();
    }
  });
  const fingerprint='a'.repeat(64), state='b'.repeat(64), browser='c'.repeat(64);
  async function envelopeFixture() {
    for(const name of ['20260906230000_provider_oauth_transactions.sql','20260924010000_delegated_instagram_oauth.sql','20261021092021_reject_non_delegated_instagram_handoffs.sql','20261101121556_linkedin_review_oauth_transaction.sql'])
      await db.query(readFileSync(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
    await db.query('update api_keys set key_fingerprint=$1',[fingerprint]);
    await db.query('update connections set api_key_id=$1 where id=$2',[fingerprint,a]);
    const binding=(await db.query('select public.capture_linkedin_review_reconnect($1,$2,$3,$4) as result',[a,'key_a',owner,fingerprint])).rows[0].result;
    return {apiKeyFingerprint:fingerprint,apiKeyRecordId:'key_a',ownerUserId:owner,provider:'linkedin-pages',nonce:'d'.repeat(32),issuedAt:new Date().toISOString(),authorizationUrl:'https://www.linkedin.com/oauth/v2/authorization?synthetic=true',returnTo:'/dashboard',useCase:'engagement-review',replaceConnectionId:a,linkedInReview:binding};
  }
  const createEnvelope=(payload:any,hash=state,client=db)=>client.query('select public.create_linkedin_review_oauth_transaction($1,$2) as result',[hash,JSON.stringify(payload)]);
  const consumeEnvelope=(hash=state,provider='linkedin-pages',binding=browser)=>db.query('select public.consume_provider_oauth_transaction($1,$2,$3) as result',[hash,provider,binding]);
  it('uses exact generic migrations end-to-end create, owner inspect, bind, consume and selected completion',async()=>{
    const payload=await envelopeFixture();
    await expect(db.query('select public.create_provider_oauth_transaction($1,$2)',[state,JSON.stringify(payload)])).rejects.toThrow('Invalid OAuth transaction');
    const unrelated=(await db.query('select * from connections where id=$1',[b])).rows[0];
    const role=await connect();try{await role.query('set role service_role');expect((await createEnvelope(payload,state,role)).rows[0].result).toBe(true);}finally{await role.end();}
    const inspected=(await db.query('select public.get_provider_oauth_transaction_for_owner($1,$2) as result',[state,owner])).rows[0].result;
    expect(inspected.linkedInReview).toEqual(payload.linkedInReview);
    expect((await consumeEnvelope()).rows[0].result).toBeNull(); // not browser bound
    expect((await db.query('select public.bind_provider_oauth_transaction($1,$2,$3) as result',[state,owner,browser])).rows[0].result.linkedInReview).toEqual(payload.linkedInReview);
    expect((await consumeEnvelope(state,'twitter')).rows[0].result).toBeNull();
    expect((await consumeEnvelope(state,'linkedin-pages','e'.repeat(64))).rows[0].result).toBeNull();
    const consumed=(await consumeEnvelope()).rows[0].result;
    expect(consumed.linkedInReview).toEqual(payload.linkedInReview);expect(consumed.replaceConnectionId).toBe(a);
    expect((await consumeEnvelope()).rows[0].result).toBeNull();
    expect((await db.query('select payload,consumed_at from provider_oauth_transactions')).rows[0].payload).toBeNull();
    const p:any[]=[a,'key_a',owner,fingerprint,consumed.linkedInReview.connectionVersion,'123',JSON.stringify(credentials)];
    expect((await call(db,p)).rows[0].result.id).toBe(a);
    expect((await call(db,p)).rows[0].result).toBeNull();
    expect((await db.query('select * from connections where id=$1',[b])).rows[0]).toEqual(unrelated);
  });
  it('rejects unexpected envelope fields, wrong provider/owner/version and leaves no intermediate row',async()=>{
    const p=await envelopeFixture();
    for(const patch of [{unexpected:'no'},{provider:'twitter'},{linkedInReview:{...p.linkedInReview,unexpected:'no'}},{linkedInReview:{...p.linkedInReview,ownerUserId:null}},{linkedInReview:{...p.linkedInReview,organizationId:'999'}},{linkedInReview:{...p.linkedInReview,connectionVersion:'2020-01-01T00:00:00Z'}},{linkedInReview:{...p.linkedInReview,existingScopes:['w_organization_social']}},{replaceConnectionId:b},{ownerUserId:'10000000-0000-0000-0000-000000000002'},{nonce:'bad'},{authorizationUrl:'http://unsafe.invalid'}]){
      await expect(createEnvelope({...p,...patch})).rejects.toThrow();
      expect((await db.query('select count(*)::int as n from provider_oauth_transactions')).rows[0].n).toBe(0);
    }
    await createEnvelope(p);
    const stored=(await db.query('select * from provider_oauth_transactions where state_hash=$1',[state])).rows[0];
    await expect(createEnvelope(p)).rejects.toThrow(/duplicate key/);
    expect((await db.query('select * from provider_oauth_transactions where state_hash=$1',[state])).rows[0]).toEqual(stored);
  });
  it('preserves expiry, revocation and one-use consume behavior with the new private envelope',async()=>{
    const p=await envelopeFixture();await createEnvelope(p);
    await db.query('select public.bind_provider_oauth_transaction($1,$2,$3)',[state,owner,browser]);
    await db.query("update provider_oauth_transactions set expires_at=now()-interval '1 second'");
    expect((await consumeEnvelope()).rows[0].result).toBeNull();
    expect((await db.query('select payload from provider_oauth_transactions')).rows[0].payload).toBeNull();
    await createEnvelope(p,'f'.repeat(64));
    await db.query('select public.bind_provider_oauth_transaction($1,$2,$3)',['f'.repeat(64),owner,browser]);
    await db.query('update api_keys set revoked_at=now()');
    expect((await consumeEnvelope('f'.repeat(64))).rows[0].result).toBeNull();
    await expect(createEnvelope(p)).rejects.toThrow('owner changed');
  });
  it('keeps ordinary Pinterest and Meta owner/delegated routes unchanged and denies public wrapper access',async()=>{
    const review=await envelopeFixture();const {linkedInReview,replaceConnectionId,...base}=review;
    for(const role of ['anon','authenticated']){const c=await connect();try{await c.query('set role '+role);await expect(createEnvelope(review,state,c)).rejects.toThrow(/permission denied/);}finally{await c.end();}}
    const acl=(await db.query("select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a where p.proname='create_linkedin_review_oauth_transaction' and a.grantee=0")).rows;expect(acl).toHaveLength(0);
    for(const [i,p] of [{...base,provider:'pinterest',useCase:'publishing',replaceConnectionId:'existing-pin'},{...base,provider:'instagram',useCase:'publishing'},{...base,provider:'instagram',useCase:'publishing',handoffMode:'delegated_instagram',expectedAccountHandle:'synthetic.owner'}].entries()){
      const hash=String(i+1).repeat(64);await db.query('select public.create_provider_oauth_transaction($1,$2)',[hash,JSON.stringify(p)]);
      const delegated=(await db.query('select public.get_provider_oauth_transaction_for_delegate($1) as result',[hash])).rows[0].result;
      if('handoffMode' in p){expect(delegated.expectedAccountHandle).toBe('synthetic.owner');await db.query('select public.bind_provider_oauth_transaction_for_delegate($1,$2)',[hash,browser]);}
      else{expect(delegated).toBeNull();await db.query('select public.bind_provider_oauth_transaction($1,$2,$3)',[hash,owner,browser]);}
      expect((await consumeEnvelope(hash,p.provider)).rows[0].result.provider).toBe(p.provider);
    }
  });

  it('does not expose an intermediate envelope before commit and rolls back without a state row',async()=>{
    const p=await envelopeFixture();const c=await connect();try{
      await c.query('begin');await createEnvelope(p,state,c);
      expect((await db.query('select count(*)::int as n from provider_oauth_transactions')).rows[0].n).toBe(0);
      await c.query('rollback');expect((await db.query('select count(*)::int as n from provider_oauth_transactions')).rows[0].n).toBe(0);
    }finally{await c.query('rollback');await c.end();}
  });
  it('preserves the existing Musa marking and browser-binding envelope flow',async()=>{
    const review=await envelopeFixture();
    await db.query(readFileSync(new URL('../supabase/migrations/20261023120822_musa_managed_workspaces.sql',import.meta.url),'utf8'));
    const {linkedInReview,replaceConnectionId,...base}=review;
    const p={...base,provider:'pinterest',useCase:'publishing',returnTo:'/integrations/musa/return'};
    await db.query('select public.create_provider_oauth_transaction($1,$2)',[state,JSON.stringify(p)]);
    const tenant='20000000-0000-0000-0000-000000000001',actor='30000000-0000-0000-0000-000000000001';
    expect((await db.query('select public.musa_mark_oauth_transaction($1,$2,$3,$4,$5,$6) as result',[state,owner,'key_a',tenant,actor,'x'.repeat(43)])).rows[0].result).toBe(true);
    expect((await db.query('select public.musa_bind_oauth_transaction($1,$2) as result',[state,browser])).rows[0].result.musaTenantId).toBe(tenant);
    const consumed=(await consumeEnvelope(state,'pinterest')).rows[0].result;expect(consumed.musaActorId).toBe(actor);expect(consumed.musaAttemptToken).toBe('x'.repeat(43));
    expect((await consumeEnvelope(state,'pinterest')).rows[0].result).toBeNull();
  });

  it('rejects null owner and empty/null fingerprints directly through the wrapper, including ownerless keys',async()=>{
    const p=await envelopeFixture();
    for(const fingerprintValue of [null,'']){
      await expect(createEnvelope({...p,apiKeyFingerprint:fingerprintValue})).rejects.toThrow();
    }
    await expect(createEnvelope({...p,ownerUserId:null})).rejects.toThrow();
    await db.query('update api_keys set user_id=null');
    await expect(createEnvelope(p)).rejects.toThrow('owner changed');
    await expect(createEnvelope({...p,ownerUserId:null,linkedInReview:{...p.linkedInReview,ownerUserId:null}})).rejects.toThrow();
    expect((await db.query('select count(*)::int as n from provider_oauth_transactions')).rows[0].n).toBe(0);
  });

});
