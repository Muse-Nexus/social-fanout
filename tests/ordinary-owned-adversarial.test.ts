import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createOrdinaryOwnedFeature, ordinaryOwnedBinding, ordinaryOwnedRequest } from '../src/lib/ordinary-owned-feature.js';
import { createOrdinaryOwnedStore, isOrdinaryOwnedJob } from '../src/lib/ordinary-owned-store.js';
import { createSupabaseApiKeyStore } from '../src/lib/supabase-api-key-store.js';
import { createSupabaseConnectionsStore } from '../src/lib/supabase-connections-store.js';
import { createSupabaseRuntimeStore } from '../src/lib/supabase-runtime-store.js';
import { fingerprintApiKey } from '../src/lib/api-key-store.js';
import { inspectMediaResponse } from '../src/lib/media-upload-inspection.js';
import { runScheduledPublishTick } from '../src/lib/scheduled-publish.js';
import { createTestAdapter } from './helpers.js';
import { hostedOwnedProof, postgresHarness, fixtureOrigin, literal } from './helpers/ordinary-owned-media-pg.js';
import type { MediaAsset } from '../src/lib/media-asset-store.js';
const actor = { ownerId: randomUUID(), keyId: 'synthetic-key', keyFingerprint: 'a'.repeat(64) };
const body = { platform: 'facebook', provider: 'meta', accountId: randomUUID(), connectionId: '', pageId: '123', text: 'Synthetic content', mediaAssetIds: [randomUUID()], mediaUrls: [], scheduledAt: null };
body.connectionId = body.accountId;

it('ordinary-owned canonical command covers shape removal and requires disjoint explicit namespace', () => {
  const first = ordinaryOwnedBinding(actor, 'owned-v1:canonical', body);
  for (const changed of [{ ...body, text: 'Changed' }, { ...body, mediaAssetIds: [] }, { ...body, mediaAssetIds: undefined }, { ...body, targets: [] }, { ...body, mediaUrls: ['https://fixture.invalid/v.mp4'] }]) {
    const next = ordinaryOwnedBinding(actor, 'owned-v1:canonical', changed);
    expect(next.identityDigest).toBe(first.identityDigest);
    expect(next.commandDigest).not.toBe(first.commandDigest);
  }
  for (const key of ['', 'legacy', 'strict-v1:abc', 'owned-v1:bad\nkey']) expect(() => ordinaryOwnedBinding(actor, key, body)).toThrow();
});
it.each([{ scheduledAt: '2030-01-01T00:00:00Z' }, { firstComment: 'Hi' }, { targets: [] }, { mediaUrls: ['https://fixture.invalid/asset'] }, { dryRun: true }, { mediaAssetIds: [randomUUID(), randomUUID()] }])('ordinary-owned unsupported shape is rejected: %j', patch => {
  expect(() => ordinaryOwnedRequest({ ...body, ...patch })).toThrow();
});
it('ordinary-owned fixed adapter rejects unknown actions and malformed responses without retry or leaks', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const store = createOrdinaryOwnedStore({ url: fixtureOrigin, serviceRoleKey: 'synthetic-secret', fetchImpl });
  await expect(store.call('not_an_rpc')).rejects.toThrow('ordinary_owned_action_invalid');
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(store.call('begin', { actor, attemptId: randomUUID() })).rejects.toThrow('ordinary_owned_store_unavailable');
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(String(fetchImpl.mock.calls[0][0])).toBe(fixtureOrigin + '/rest/v1/rpc/ordinary_owned_media_v1');
  expect(fetchImpl.mock.calls[0][1]?.redirect).toBe('error');
  expect(isOrdinaryOwnedJob({ id: 'oow1_' + randomUUID() })).toBe(true);
});

describe.skipIf(!hostedOwnedProof)('ordinary-owned actual initialized app / fixed RPC / PostgREST14 / PG16-17', () => {
  let pg: ReturnType<typeof postgresHarness>;
  beforeAll(() => {
    pg = postgresHarness();
    expect(pg.sql("select current_setting('server_version_num')::integer/10000 in (16,17) and inet_server_addr() is null")).toBe('t');
    expect(pg.sql("select to_regprocedure('public.ordinary_owned_media_v1(jsonb)') is not null")).toBe('t');
  });
  async function fixture() {
    pg.faults.splice(0); pg.before(undefined);
    const ownerId = randomUUID();
    pg.sql(`insert into auth.users(id) values(${literal(ownerId)});`);
    const keys = createSupabaseApiKeyStore(pg.options);
    const key = await keys.create('Synthetic ordinary-owned fixture', ownerId, { billing: { plan: 'pro', status: 'active', source: 'stripe' } });
    const who = { ownerId, keyId: key.id, keyFingerprint: fingerprintApiKey(key.key) };
    const connections = createSupabaseConnectionsStore(pg.options);
    // Exact ordinary OAuth storage shape, not invented scope/enrollment metadata.
    const credentials = { userId: 'synthetic-meta-user', accessToken: 'synthetic-user-secret', tokenType: 'long_lived', expiresIn: 86400, defaultPageId: '123', expiresAt: new Date(Date.now() + 86400000).toISOString(), pages: [{ id: '123', name: 'Synthetic Page', accessToken: 'synthetic-page-secret' }] };
    const connection = await connections.create({ apiKeyId: who.keyFingerprint, provider: 'meta', handle: 'Synthetic-' + ownerId, credentials });
    // Explicit synthetic operator enrollment; not production/storage readiness evidence.
    pg.sql(`insert into ordinary_owned_private.controls(owner_id,state,bucket,owner_bytes,global_bytes,pending_limit,read_seconds,retention_seconds,storage_immutable_verified) values(${literal(ownerId)},'active','synthetic-private',524288000,1099511627776,100,300,86400,true);`);
    const store = createOrdinaryOwnedStore(pg.options), runtime = createSupabaseRuntimeStore(pg.options);
    const bytes = (mime: string) => { const b = new Uint8Array(32); if (mime === 'image/jpeg') { b.set([255,216,255]); b.set([255,217],30); } else { b.set([0,0,0,24,102,116,121,112,105,115,111,109]); } return b; };
    const uploads = {
      issue: vi.fn(async (asset: MediaAsset) => ({ url: `https://storage.fixture.invalid/${asset.objectPath}`, token: 'synthetic-upload-secret', authorizationExpiresAt: asset.authorizationExpiresAt })),
      inspect: vi.fn(async (asset: MediaAsset) => inspectMediaResponse(new Response(bytes(asset.mime), { headers: { 'content-type': asset.mime, 'content-length': String(asset.bytes) } }), asset.bytes)),
    };
    const reads = { sign: vi.fn(async (asset: MediaAsset) => ({ url: `https://storage.fixture.invalid/${asset.objectPath}?synthetic-read-secret`, expiresAt: Date.now() + 180000 })), validate: (_asset: MediaAsset, capability: { expiresAt: number }) => capability.expiresAt > Date.now() };
    const send = vi.fn(async (context: Parameters<Parameters<typeof createOrdinaryOwnedFeature>[0]['send']>[0]) => ({ outcome: context.attempt.mediaKind === 'video' ? 'accepted' as const : 'published' as const, nativeReceiptId: context.attempt.mediaKind === 'video' ? '987654' : '123_456' }));
    const feature = createOrdinaryOwnedFeature({ enabled: true, store, uploads, reads, send });
    const app = () => createApp({ apiKeys: [], apiKeyStore: keys, connectionsStore: connections, runtimeStore: runtime, adapter: createTestAdapter(), ordinaryOwnedMedia: feature });
    const target = { connectionId: connection.id, pageId: '123' };
    const command = (assetId: string) => ({ ...body, accountId: connection.id, connectionId: connection.id, mediaAssetIds: [assetId] });
    const reserve = async (mime = 'image/jpeg') => {
      const result = await request(app()).post('/v1/owned-media').set('x-api-key', key.key).send({ ...target, mime, bytes: 32 }).expect(201);
      const assetId = result.body.asset.id as string;
      expect(assetId).toMatch(/^[a-f0-9-]{36}$/u);
      await request(app()).post(`/v1/owned-media/${assetId}/finalize`).set('x-api-key', key.key).expect(200);
      return assetId;
    };
    const publish = (input: object, commandKey = 'owned-v1:' + randomUUID()) => request(app()).post('/v1/publish').set('x-api-key', key.key).set('Idempotency-Key', commandKey).send(input);
    return { ownerId, keys, key, who, connection, connections, credentials, store, runtime, uploads, reads, send, feature, app, target, command, reserve, publish };
  }

  it('ordinary-owned reserve/finalize uses real owner/key/Page authorization and exact streamed bytes', async () => {
    const f = await fixture(), aid = await f.reserve();
    expect((await f.feature.get(f.who, aid))?.status).toBe('verified');
    for (const who of [{ ...f.who, ownerId: randomUUID() }, { ...f.who, keyId: 'foreign-key' }, { ...f.who, keyFingerprint: 'b'.repeat(64) }]) {
      await expect(f.feature.get(who, aid)).rejects.toThrow();
      await expect(f.feature.finalize(who, aid)).rejects.toThrow();
    }
    await expect(f.feature.reserve(f.who, { ...f.target, pageId: '999' }, { mime: 'image/jpeg', bytes: 32 })).rejects.toThrow();
    f.uploads.inspect.mockImplementationOnce(async () => inspectMediaResponse(new Response(new Uint8Array(31), { headers: { 'content-type': 'image/jpeg', 'content-length': '32' } }), 32));
    const bad = await f.feature.reserve(f.who, f.target, { mime: 'image/jpeg', bytes: 32 });
    expect((await f.feature.finalize(f.who, bad.asset.id))?.status).not.toBe('verified');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('ordinary-owned concurrent identical commands admit one send; changed body and family conflict before dispatch', async () => {
    const f = await fixture(), aid = await f.reserve(), key = 'owned-v1:parallel';
    const command = f.command(aid);
    const results = await Promise.all(Array.from({ length: 6 }, () => f.publish(command, key)));
    expect(results.every(r => r.status === 202)).toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
    expect(new Set(results.map(r => r.body.jobId)).size).toBe(1);
    expect(pg.sql(`select count(*) from ordinary_owned_private.attempts where key_id=${literal(f.key.id)}`)).toBe('1');
    for (const changed of [{ ...command, text: 'Different' }, { ...command, mediaAssetIds: [] }, { ...command, mediaAssetIds: undefined, mediaUrls: ['https://fixture.invalid/video.mp4'] }]) await f.publish(changed, key).expect(409);
    await f.publish(command, key).expect(202);
    expect(f.send).toHaveBeenCalledOnce();
    expect((await f.keys.lookup(f.key.key))?.usage.publishAttempts).toBe(1);
  });

  it.each(['image/jpeg', 'video/mp4'])('ordinary-owned %s receipt is truthful, URL-free, never scheduler/replay eligible', async mime => {
    const f = await fixture(), aid = await f.reserve(mime), result = await f.publish(f.command(aid)).expect(202);
    expect(result.body.status).toBe(mime === 'video/mp4' ? 'queued' : 'published');
    expect(result.body.providerPostId).toBe(mime === 'video/mp4' ? '987654' : '123_456');
    const job = await f.runtime.getJob!(result.body.jobId);
    expect(job?.mediaUrls).toEqual([]);
    expect(JSON.stringify(job)).not.toMatch(/https?:|synthetic-(page|read|upload|user)-secret/u);
    await request(f.app()).post(`/v1/publish/replay/${result.body.jobId}`).set('x-api-key', f.key.key).expect(409);
    await runScheduledPublishTick({ runtimeStore: f.runtime, apiKeyStore: f.keys, connectionsStore: f.connections, adapter: createTestAdapter() });
    expect(f.send).toHaveBeenCalledOnce();
    expect(() => pg.sql(`set role service_role;update publish_jobs set original_request='{}',status='scheduled',scheduled_at=now() where id=${literal(result.body.jobId)}`)).toThrow();
  });

  it.each(['admit', 'begin', 'settle'])('ordinary-owned committed %s response loss never repeats native admission', async action => {
    const f = await fixture(), aid = await f.reserve(), command = f.command(aid), key = 'owned-v1:lost-' + action;
    pg.faults.push({ action, stage: 'after' });
    await f.publish(command, key);
    expect(pg.faults).toHaveLength(0);
    const expectedSends = action === 'settle' ? 1 : 0;
    expect(f.send).toHaveBeenCalledTimes(expectedSends);
    const before = pg.commands.filter(x => x === 'begin').length;
    await f.publish(command, key).expect(202);
    expect(f.send).toHaveBeenCalledTimes(expectedSends);
    expect(pg.commands.filter(x => x === 'begin')).toHaveLength(before);
  });

  it('ordinary-owned native response loss stays unknown across fresh initialized apps without resend', async () => {
    const f = await fixture(), aid = await f.reserve(), command = f.command(aid), key = 'owned-v1:native-unknown';
    f.send.mockRejectedValue(Error('Synthetic native outcome unknown'));
    const first = await f.publish(command, key).expect(202);
    expect(first.body.status).toBe('action_required');
    await f.publish(command, key).expect(202);
    expect(f.send).toHaveBeenCalledOnce();
    expect((await f.keys.lookup(f.key.key))?.usage.publishAttempts).toBe(0);
  });

  it.each(['key', 'owner', 'connection'])('ordinary-owned real %s revocation lock wins before begin; no native effect', async kind => {
    const f = await fixture(), aid = await f.reserve();
    let holding: Promise<string> | undefined;
    pg.before(async action => {
      if (action !== 'begin') return;
      pg.before(undefined);
      const mutation = kind === 'key' ? `update api_keys set revoked_at=now() where id=${literal(f.key.id)}` : kind === 'owner' ? `update auth.users set banned_until=now()+interval '1 hour' where id=${literal(f.ownerId)}` : `update connections set status='revoked' where id=${literal(f.connection.id)}`;
      holding = pg.concurrentSql(`begin;set local application_name='ordinary_owned_revoke';${mutation};select pg_sleep(0.5);commit;`);
      await pg.awaitLock('ordinary_owned_revoke');
    });
    await f.publish(f.command(aid)).expect(202);
    await holding;
    expect(f.send).not.toHaveBeenCalled();
  }, 15000);

  it('ordinary-owned begin returns exact frozen Page credential and consumes a one-use marker', async () => {
    const f = await fixture(), aid = await f.reserve();
    f.send.mockImplementationOnce(async context => {
      expect(context.credentials).toEqual({ pageAccessToken: 'synthetic-page-secret' });
      const repeat = await f.store.call('begin', { actor: f.who, attemptId: context.attempt.id, readExpiresAt: Date.now() + 30000 });
      expect(repeat).not.toMatchObject({ allowed: true });
      pg.sql(`update connections set credentials=jsonb_set(credentials,'{pages,0,accessToken}','"synthetic-replacement"') where id=${literal(f.connection.id)}`);
      expect(context.credentials.pageAccessToken).toBe('synthetic-page-secret');
      return { outcome: 'published', nativeReceiptId: '123_456' };
    });
    await f.publish(f.command(aid)).expect(202);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each(['owner', 'key', 'connection'])('ordinary-owned real %s deletion purges rich data immediately and retains random cleanup obligations', async kind => {
    const f = await fixture(), aid = await f.reserve(), key = 'owned-v1:erase';
    const result = await f.publish(f.command(aid), key).expect(202);
    const attemptId = pg.sql(`select id from ordinary_owned_private.attempts where job_id=${literal(result.body.jobId)}`);
    pg.sql(`insert into published_posts(job_id,account_id,platform,text,status,provider) select id,account_id,platform,text,status,provider from publish_jobs where id=${literal(result.body.jobId)}`);
    const mutation = kind === 'owner' ? `delete from auth.users where id=${literal(f.ownerId)}` : kind === 'key' ? `delete from api_keys where id=${literal(f.key.id)}` : `delete from connections where id=${literal(f.connection.id)}`;
    pg.sql(mutation);
    expect(pg.sql(`select count(*) from publish_jobs where id=${literal(result.body.jobId)}`)).toBe('0');
    const asset = JSON.parse(pg.sql(`select row_to_json(a) from ordinary_owned_private.assets a where id=${literal(aid)}`));
    const attempt = JSON.parse(pg.sql(`select row_to_json(t) from ordinary_owned_private.attempts t where id=${literal(attemptId)}`));
    for (const field of ['owner_id','key_id','key_fingerprint','connection_id','page_id','authority_digest','mime','bytes']) expect(asset[field], field).toBeNull();
    for (const field of ['owner_id','key_id','key_fingerprint','identity_digest','command_digest','connection_id','page_id','authority_digest','job_id','media_kind','native_receipt_id']) expect(attempt[field], field).toBeNull();
    expect(asset.state).toBe('erased'); expect(attempt.state).toBe('erased');
    expect(pg.sql(`select count(*) from published_posts where job_id=${literal(result.body.jobId)}`)).toBe('0');
    expect(asset.object_path).toBe(`assets/${aid}.jpg`);
    expect(asset.cleanup_state).not.toBe('cleaned');
    expect(asset.reserved_bytes).toBeGreaterThan(0);
    expect(JSON.stringify([asset,attempt])).not.toMatch(/Synthetic content|synthetic-(page|read|upload|user)-secret/u);
    // Stale settlement cannot restore the removed public job or content.
    await f.store.call('settle', { actor: f.who, attemptId, outcome: 'published', nativeReceiptId: '123_456' }).catch(() => null);
    expect(pg.sql(`select count(*) from publish_jobs where id=${literal(result.body.jobId)}`)).toBe('0');
    expect(pg.sql(`select state from ordinary_owned_private.attempts where id=${literal(attemptId)}`)).toBe('erased');
  });

  it('ordinary-owned connection-only erase ends identifying key index, old asset never re-admits, genuinely new asset is separate', async () => {
    const f = await fixture(), aid = await f.reserve(), key = 'owned-v1:retained-history';
    await f.publish(f.command(aid), key).expect(202);
    pg.sql(`delete from connections where id=${literal(f.connection.id)}`);
    expect((await f.keys.lookup(f.key.key))?.id).toBe(f.key.id);
    expect(await f.feature.lookup(f.who, key, f.command(aid))).toEqual({ status: 'absent' });
    const replacement = await f.connections.create({ apiKeyId: f.who.keyFingerprint, provider: 'meta', handle: 'Reconnected synthetic', credentials: f.credentials });
    const newTarget = { connectionId: replacement.id, pageId: '123' };
    const stale = { ...f.command(aid), accountId: replacement.id, connectionId: replacement.id };
    await expect(f.feature.publish(f.who, key, stale, 'sfu_' + 'a'.repeat(64))).rejects.toThrow();
    expect(f.send).toHaveBeenCalledOnce();
    const fresh = await f.feature.reserve(f.who, newTarget, { mime: 'image/jpeg', bytes: 32 });
    expect(fresh.asset.id).not.toBe(aid);
    await f.feature.finalize(f.who, fresh.asset.id);
    const next = await f.feature.publish(f.who, key, { ...stale, mediaAssetIds: [fresh.asset.id] }, 'sfu_' + 'b'.repeat(64));
    expect(next.attempt.status).toBe('published');
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(pg.sql(`select state from ordinary_owned_private.assets where id=${literal(aid)}`)).toBe('erased');
  });

  it.each(['key-transfer','connection-transfer','fingerprint','page-token','page-list'])('ordinary-owned %s invalidates old bound assets without same-owner re-adoption', async mutation => {
    const f = await fixture(), aid = await f.reserve(), other = await fixture();
    const statement = mutation === 'key-transfer' ? `update api_keys set user_id=${literal(other.ownerId)} where id=${literal(f.key.id)}` : mutation === 'connection-transfer' ? `update connections set api_key_id=${literal(other.who.keyFingerprint)} where id=${literal(f.connection.id)}` : mutation === 'fingerprint' ? `update api_keys set key_fingerprint=${literal('c'.repeat(64))} where id=${literal(f.key.id)}` : mutation === 'page-token' ? `update connections set credentials=jsonb_set(credentials,'{pages,0,accessToken}','"replacement"') where id=${literal(f.connection.id)}` : `update connections set credentials=jsonb_set(credentials,'{pages}','[]') where id=${literal(f.connection.id)}`;
    pg.sql(statement);
    const outcome = await f.feature.publish(f.who, 'owned-v1:stale-authority', f.command(aid), 'sfu_' + 'c'.repeat(64)).catch(() => null);
    expect(outcome?.freshAcceptance ?? false).toBe(false);
    expect(f.send).not.toHaveBeenCalled();
    if (mutation === 'key-transfer' || mutation === 'connection-transfer') expect(Number(pg.sql(`select epoch from ordinary_owned_private.controls where owner_id=${literal(other.ownerId)}`))).toBeGreaterThan(0);
  });

  it('ordinary-owned direct runtime role cannot erase fences or manufacture begin/asset state', async () => {
    const f = await fixture(), aid = await f.reserve();
    for (const sql of [
      `delete from ordinary_owned_private.assets where id=${literal(aid)}`,
      `update ordinary_owned_private.assets set upload_claimed=false where id=${literal(aid)}`,
      `delete from ordinary_owned_private.attempts`,
      `update ordinary_owned_private.controls set state='active'`,
    ]) expect(() => pg.sql('set role service_role;' + sql)).toThrow();
    expect(pg.sql("select has_function_privilege('anon','public.ordinary_owned_media_v1(jsonb)','EXECUTE')")).toBe('f');
    expect(pg.sql("select has_function_privilege('authenticated','public.ordinary_owned_media_v1(jsonb)','EXECUTE')")).toBe('f');
    expect(pg.sql("select prosecdef from pg_proc where oid='public.ordinary_owned_media_v1(jsonb)'::regprocedure")).toBe('t');
  });


  it('ordinary-owned concurrent fixed-RPC begin consumes exactly once and rejects forged image receipts', async () => {
    const f = await fixture(), aid = await f.reserve(), command = f.command(aid);
    const admitted = await f.store.call('admit', { actor: f.who, ...ordinaryOwnedBinding(f.who, 'owned-v1:rpc-begin', command), request: command, assetId: aid, publishUseReceipt: 'sfu_' + 'd'.repeat(64) }) as { attempt: { id: string } };
    const attemptId = admitted.attempt.id;
    await f.store.call('sign_read', { actor: f.who, attemptId });
    expect(await f.store.call('sign_read', { actor: f.who, attemptId })).toBeNull();
    const begun = await Promise.all(Array.from({ length: 8 }, () => f.store.call('begin', { actor: f.who, attemptId, readExpiresAt: Date.now() + 180000 })));
    expect(begun.filter(value => (value as { allowed?: boolean } | null)?.allowed)).toHaveLength(1);
    for (const nativeReceiptId of ['123', '999_456']) await expect(f.store.call('settle', { actor: f.who, attemptId, outcome: 'published', nativeReceiptId })).rejects.toThrow();
    expect(pg.sql(`select state from ordinary_owned_private.attempts where id=${literal(attemptId)}`)).toBe('begun');
    const settled = await f.store.call('settle', { actor: f.who, attemptId, outcome: 'published', nativeReceiptId: '123_456' }) as { attempt: { status: string } };
    expect(settled.attempt.status).toBe('published');
    expect(f.send).not.toHaveBeenCalled(); // Direct RPC proof does not call a provider.
  });

  it('ordinary-owned actual deadlock retry rechecks committed revocation before external send', async () => {
    const f = await fixture(), aid = await f.reserve();
    const deadlocksBefore = Number(pg.sql("select deadlocks from pg_stat_database where datname=current_database()"));
    let writer: Promise<string> | undefined;
    pg.before(async action => {
      if (action !== 'begin') return;
      pg.before(undefined);
      // DML may already hold key before it asks for owner: the documented
      // owner -> key claim order cannot wish that target-row lock away.
      // Wait for this exact PostgREST RPC to block on our held key before
      // requesting owner. No elapsed-time assumption may stand in for a cycle.
      // The writer's longer detector timeout makes the real RPC abort first.
      writer = pg.concurrentSql(`begin;set local deadlock_timeout='10s';set local application_name='ordinary_owned_deadlock';select id from api_keys where id=${literal(f.key.id)} for update;
        do $barrier$ declare deadline timestamptz:=clock_timestamp()+interval '5 seconds'; begin
          loop
            perform pg_stat_clear_snapshot();
            exit when exists(select 1 from pg_stat_activity where usename='ordinary_owned_test_authenticator' and query like '%ordinary_owned_media_v1%' and pg_backend_pid()=any(pg_blocking_pids(pid)));
            if clock_timestamp()>deadline then raise exception 'synthetic_blocker_not_observed';end if;
            perform pg_sleep(0.02);
          end loop;
        end $barrier$;
        select id from auth.users where id=${literal(f.ownerId)} for update;
        update connections set status='revoked' where id=${literal(f.connection.id)};commit;`);
      await pg.awaitLock('ordinary_owned_deadlock');
    });
    const result = await f.publish(f.command(aid), 'owned-v1:deadlock').expect(202);
    await writer;
    // Pinned PostgREST/Hasql may retry 40P01 inside this one HTTP request.
    // Prove the server actually aborted a cycle, then that fresh authority won.
    await pg.awaitDeadlockCount(deadlocksBefore + 1);
    expect(pg.sql(`select status from connections where id=${literal(f.connection.id)}`)).toBe('revoked');
    expect(result.body.status).toBe('action_required');
    expect(f.send).not.toHaveBeenCalled();
    expect(pg.sql(`select state from ordinary_owned_private.attempts where key_id=${literal(f.key.id)}`)).not.toBe('begun');
    await f.publish(f.command(aid), 'owned-v1:deadlock').expect(202);
    expect(f.send).not.toHaveBeenCalled();
  }, 20000);

  it('ordinary-owned upload signing is one-use; unknown signing and late absence never imply terminal cleanup', async () => {
    const f = await fixture();
    const reserved = await f.feature.reserve(f.who, f.target, { mime: 'image/jpeg', bytes: 32 });
    expect(await f.store.call('sign_upload', { actor: f.who, assetId: reserved.asset.id })).toEqual({ asset: null });
    await f.feature.finalize(f.who, reserved.asset.id);
    expect(await f.store.call('sign_upload', { actor: f.who, assetId: reserved.asset.id })).toEqual({ asset: null });
    await expect(f.feature.finalize(f.who, reserved.asset.id)).rejects.toThrow();
    await f.feature.cancel(f.who, reserved.asset.id);
    const claim = randomUUID();
    const cleanup = await f.store.call('cleanup_begin', { assetId: reserved.asset.id, claim }) as { bucket: string; objectPath: string };
    const result = await f.store.call('cleanup_finish', { assetId: reserved.asset.id, claim, evidence: { protocolVersion:1,outcome:'api_absent',versioningMode:'reported_disabled', bucket: cleanup.bucket, objectPath: cleanup.objectPath, cleanupClaim: claim, deleteAcknowledged: true, apiAbsenceConfirmed: true, privateBucketVerified: true, accessScopeVerified: true } });
    expect(result).toEqual({ state: 'absent_observed' });
    expect(pg.sql(`select reserved_bytes>0 and cleanup_state='absent_observed' from ordinary_owned_private.assets where id=${literal(reserved.asset.id)}`)).toBe('t');
    // The synthetic deletion response is not proof that a replayed storage PUT
    // cannot recreate bytes. The retained obligation is intentionally not terminally removed.
    f.uploads.issue.mockRejectedValueOnce(Error('Synthetic uncertain signer'));
    await expect(f.feature.reserve(f.who, f.target, { mime: 'image/jpeg', bytes: 32 })).rejects.toThrow();
    expect(pg.sql(`select count(*) from ordinary_owned_private.assets where key_id=${literal(f.key.id)} and state='canceled' and upload_claimed`)).toBe('2');
  });


  it('ordinary-owned API absence releases only logical admission reservation after known horizon', async () => {
    const f=await fixture(),reserved=await f.feature.reserve(f.who,f.target,{mime:'image/jpeg',bytes:32});
    await f.feature.cancel(f.who,reserved.asset.id);
    pg.sql(`update ordinary_owned_private.assets set late_write_seconds=0,authorization_expires_at=clock_timestamp()-interval '1 hour',read_horizon=clock_timestamp()-interval '1 hour',cleanup_due_at=clock_timestamp() where id=${literal(reserved.asset.id)}`);
    const claim=randomUUID();const cleanup=await f.store.call('cleanup_begin',{assetId:reserved.asset.id,claim}) as {bucket:string;objectPath:string};
    const evidence={protocolVersion:1,outcome:'api_absent',bucket:cleanup.bucket,objectPath:cleanup.objectPath,cleanupClaim:claim,deleteAcknowledged:false,apiAbsenceConfirmed:true,privateBucketVerified:true,accessScopeVerified:true,versioningMode:'reported_disabled'};
    expect(await f.store.call('cleanup_finish',{assetId:reserved.asset.id,claim,evidence})).toEqual({state:'removed'});
    expect(pg.sql(`select cleanup_state from ordinary_owned_private.assets where id=${literal(reserved.asset.id)}`)).toBe('removed');
    expect(await f.store.call('cleanup_begin',{assetId:reserved.asset.id,claim:randomUUID()})).toBeNull();
    // No native replay, physical-erasure or provider-billing claim is implied.
    expect(f.send).not.toHaveBeenCalled();
  });

  it('ordinary-owned pre-horizon absence cannot release reservation by settling after the horizon', async () => {
    const f=await fixture(),reserved=await f.feature.reserve(f.who,f.target,{mime:'image/jpeg',bytes:32});
    await f.feature.cancel(f.who,reserved.asset.id);
    pg.sql(`update ordinary_owned_private.assets set late_write_seconds=0,authorization_expires_at=clock_timestamp()+interval '1 second',read_horizon=null,cleanup_due_at=clock_timestamp() where id=${literal(reserved.asset.id)}`);
    const claim=randomUUID();const cleanup=await f.store.call('cleanup_begin',{assetId:reserved.asset.id,claim}) as {bucket:string;objectPath:string};
    expect(pg.sql(`select cleanup_started_at<authorization_expires_at from ordinary_owned_private.assets where id=${literal(reserved.asset.id)}`)).toBe('t');
    // Synthetic API absence is observed now; an authorized late PUT could still land.
    const evidence={protocolVersion:1,outcome:'api_absent',bucket:cleanup.bucket,objectPath:cleanup.objectPath,cleanupClaim:claim,deleteAcknowledged:false,apiAbsenceConfirmed:true,privateBucketVerified:true,accessScopeVerified:true,versioningMode:'reported_disabled'};
    pg.sql('select pg_sleep(1.1)');
    expect(await f.store.call('cleanup_finish',{assetId:reserved.asset.id,claim,evidence})).toEqual({state:'absent_observed'});
    expect(pg.sql(`select reserved_bytes>0 and cleanup_state<>'removed' from ordinary_owned_private.assets where id=${literal(reserved.asset.id)}`)).toBe('t');
  });

  it.each(['DISABLED','ENABLED','SUSPENDED','public','missing'])('ordinary-owned missing REST field rechecks exact bucket metadata at finish: %s', async mode => {
    const f=await fixture(),reserved=await f.feature.reserve(f.who,f.target,{mime:'image/jpeg',bytes:32});
    await f.feature.cancel(f.who,reserved.asset.id);
    // Minimal hosted metadata fixture, NOT native Storage API compatibility proof.
    pg.sql(`create schema if not exists storage; create table if not exists storage.buckets(id text primary key,public boolean not null,versioning_status text);
      insert into storage.buckets(id,public,versioning_status) values('synthetic-private',false,'DISABLED') on conflict(id) do update set public=false,versioning_status='DISABLED';
      update ordinary_owned_private.assets set late_write_seconds=0,authorization_expires_at=clock_timestamp()-interval '1 hour',read_horizon=null,cleanup_due_at=clock_timestamp() where id=${literal(reserved.asset.id)}`);
    const policy=pg.sql(`select policy_version from ordinary_owned_private.assets where id=${literal(reserved.asset.id)}`);
    const claim=randomUUID();const cleanup=await f.store.call('cleanup_begin',{assetId:reserved.asset.id,claim,projectRef:'abcdefghijklmnopqrst',policyVersion:policy}) as {bucket:string;objectPath:string;versioningEvidence:unknown};
    expect(cleanup.versioningEvidence).toMatchObject({versioningStatus:'DISABLED',policyVersion:policy});
    if(mode==='missing') pg.sql("delete from storage.buckets where id='synthetic-private'");
    else if(mode==='public') pg.sql("update storage.buckets set public=true where id='synthetic-private'");
    else pg.sql(`update storage.buckets set versioning_status=${literal(mode)} where id='synthetic-private'`);
    const evidence={protocolVersion:1,outcome:'api_absent',bucket:cleanup.bucket,objectPath:cleanup.objectPath,cleanupClaim:claim,deleteAcknowledged:false,apiAbsenceConfirmed:true,privateBucketVerified:true,accessScopeVerified:true,versioningMode:'metadata_disabled'};
    expect(await f.store.call('cleanup_finish',{assetId:reserved.asset.id,claim,evidence})).toEqual({state:mode==='DISABLED'?'removed':'pending'});
    if(mode!=='DISABLED') expect(pg.sql(`select reserved_bytes>0 and cleanup_state<>'removed' from ordinary_owned_private.assets where id=${literal(reserved.asset.id)}`)).toBe('t');
    pg.sql("delete from storage.buckets where id='synthetic-private'");
  });

  it.each(['missing-page','duplicate-page','wrong-page','empty-token','missing-expiry','expired-token'])('ordinary-owned actual callback shape rejects %s before upload signing', async kind => {
    const f = await fixture();
    const credentials: Record<string, unknown> = structuredClone(f.credentials);
    if (kind === 'missing-page') credentials.pages = [];
    if (kind === 'duplicate-page') credentials.pages = [...f.credentials.pages,...f.credentials.pages];
    if (kind === 'wrong-page') credentials.pages = [{ ...f.credentials.pages[0], id: '999' }];
    if (kind === 'empty-token') credentials.pages = [{ ...f.credentials.pages[0], accessToken: '' }];
    if (kind === 'missing-expiry') delete credentials.expiresAt;
    if (kind === 'expired-token') credentials.expiresAt = new Date(Date.now() - 60000).toISOString();
    pg.sql(`update connections set credentials=${literal(credentials)}::jsonb where id=${literal(f.connection.id)}`);
    await expect(f.feature.reserve(f.who, f.target, { mime: 'image/jpeg', bytes: 32 })).rejects.toThrow();
    expect(f.uploads.issue).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('ordinary-owned refresh expiry matches actual dual-expiry parser, without stale asset adoption', async () => {
    const f = await fixture(), old = await f.reserve();
    pg.sql(`update connections set credentials=credentials||jsonb_build_object('expiresAt','2000-01-01T00:00:00.000Z','userAccessTokenExpiresAt',${Date.now()+86400000}) where id=${literal(f.connection.id)}`);
    const fresh = await f.feature.reserve(f.who, f.target, { mime: 'image/jpeg', bytes: 32 });
    expect(fresh.asset.id).not.toBe(old);
    expect(await f.feature.get(f.who, old)).toBeNull();
    expect(f.send).not.toHaveBeenCalled();
  });


  it('ordinary-owned concurrent reservations cannot oversubscribe the finite owner cap', async () => {
    const f = await fixture();
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => f.feature.reserve(f.who, f.target, { mime: 'image/jpeg', bytes: 32 })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(10);
    expect(pg.sql(`select sum(reserved_bytes) from ordinary_owned_private.assets where owner_id=${literal(f.ownerId)}`)).toBe('524288000');
    expect(f.uploads.issue).toHaveBeenCalledTimes(10);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('ordinary-owned absent feature stays OFF and reserved namespace cannot fall back to generic dispatch', async () => {
    const f = await fixture();
    const app = createApp({ apiKeys: [], apiKeyStore: f.keys, connectionsStore: f.connections, runtimeStore: f.runtime, adapter: createTestAdapter() });
    const config = await request(app).get('/v1/owned-media/config').set('x-api-key', f.key.key).expect(200);
    expect(config.body.available).toBe(false);
    await request(app).post('/v1/publish').set('x-api-key', f.key.key).set('Idempotency-Key', 'owned-v1:disabled').send({ ...f.command(randomUUID()), mediaAssetIds: [] }).expect(503);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.uploads.issue).not.toHaveBeenCalled();
  });

});
