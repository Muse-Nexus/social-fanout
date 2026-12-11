import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PUBLISHING_CONTRACTS } from '../src/providers/publishing-capabilities.js';
const source = readFileSync(new URL('../public/publishing-attempts.js', import.meta.url), 'utf8');
function harness(storage = new Map<string,string>()) {
  const locks = new Map<string,Promise<unknown>>();
  const root: any = { crypto: webcrypto, TextEncoder, Uint8Array, navigator: { locks: { request: (id: string, callback: () => unknown) => {
    const pending = (locks.get(id) || Promise.resolve()).then(callback);
    locks.set(id, pending.catch(() => {})); return pending;
  } } }, localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string,value: string) => storage.set(key,value) } };
  runInNewContext(source, root);
  return { root, storage, send: root.SFPublishAttempts.send };
}
describe('multi-destination browser attempt fence', () => {
  it('blocks repeat/concurrent exact destination without storing content or credentials', async () => {
    const { send, storage } = harness(); let calls = 0;
    const input = { scope: 'secret-key', body: { text: 'private text', connectionId: 'a' }, isCurrent: () => true, send: async () => { calls++; return { ok: true, json: async () => ({ ok: true, jobId: 'job' }) }; } };
    const outcomes = await Promise.all([send(input), send(input)]);
    expect(calls).toBe(1);
    expect(outcomes.filter(outcome => outcome.payload?.jobId === 'job')).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome.message?.includes('not sent again'))).toHaveLength(1);
    expect(JSON.stringify([...storage])).not.toMatch(/secret-key|private text/);
  });
  it.each([0, 1])('keeps one dispatch when digest %s completes first', async (winner) => {
    const { root, send, storage } = harness(); let calls = 0;
    const resolveDigests: Array<(digest: ArrayBuffer) => void> = [];
    root.crypto = { subtle: { digest: () => new Promise<ArrayBuffer>(resolve => resolveDigests.push(resolve)) } };
    const input = { scope: 'secret-key', body: { text: 'private text', connectionId: 'a' }, isCurrent: () => true, send: async () => { calls++; return { ok: true, json: async () => ({ ok: true, jobId: 'job' }) }; } };
    const attempts = [send(input), send(input)];
    expect(resolveDigests).toHaveLength(2);
    const digest = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([input.scope, input.body])));
    resolveDigests[winner](digest);
    expect((await attempts[winner]).payload.jobId).toBe('job');
    resolveDigests[1 - winner](digest);
    expect((await attempts[1 - winner]).message).toContain('not sent again');
    expect(calls).toBe(1);
    expect(JSON.stringify([...storage])).not.toMatch(/secret-key|private text/);
  });
  it('fences interrupted and rejected outcomes instead of blindly retrying', async () => {
    const { send } = harness(); let calls = 0;
    const input = { scope: 'key', body: { text: 'text' }, isCurrent: () => true, send: async () => { calls++; throw new Error('network'); } };
    expect((await send(input)).message).toContain('Outcome unknown');
    await send(input); expect(calls).toBe(1);
  });
  it('isolates accounts and key scopes and stops on scope change', async () => {
    const { send } = harness(); let calls = 0;
    const input = { scope: 'key-a', body: { connectionId: 'one' }, isCurrent: () => true, send: async () => { calls++; return { ok: true, json: async () => ({ok:true}) }; } };
    await send(input); await send({...input, scope:'key-b'}); await send({...input, body:{connectionId:'two'}});
    await send({...input, body:{connectionId:'three'}, isCurrent:()=>false}); expect(calls).toBe(3);
  });
  it('says a repeated scheduled post is already scheduled without sending it again', async () => {
    const { send, storage } = harness(); let calls = 0;
    const input = { scope: 'secret-key', body: { text: 'private text', connectionId: 'a', scheduledAt: '2030-01-02T03:04:00.000Z' }, isCurrent: () => true,
      send: async () => { calls++; return { ok: true, json: async () => ({ ok: true, jobId: 'job_1', status: 'scheduled', scheduledAt: '2030-01-02T03:04:00.000Z' }) }; } };
    expect((await send(input)).payload.status).toBe('scheduled');
    const repeat = await send(input);
    expect(calls).toBe(1);
    expect(repeat.already).toBe('scheduled');
    expect(repeat.jobId).toBe('job_1');
    expect(repeat.scheduledAt).toBe('2030-01-02T03:04:00.000Z');
    expect(repeat.message).toMatch(/^Already scheduled for .+\. It was not sent again\./);
    expect(repeat.message).not.toContain('attempted');
    expect(JSON.stringify([...storage])).not.toMatch(/secret-key|private text/);
  });
  it('words an older scheduled attempt without a saved outcome as a schedule check', async () => {
    const { send } = harness(); let calls = 0;
    const input = { scope: 'key', body: { text: 't', scheduledAt: '2030-01-02T03:04:00.000Z' }, isCurrent: () => true, send: async () => { calls++; throw new Error('network'); } };
    await send(input);
    const repeat = await send(input);
    expect(calls).toBe(1);
    expect(repeat.already).toBeUndefined();
    expect(repeat.message).toContain('already sent to be scheduled');
    expect(repeat.message).toContain('not sent again');
  });
  it('fails closed without coordination or durable browser storage', async () => {
    const { root, send } = harness(); let calls = 0;
    const input = { scope: 'key', body: {}, isCurrent:()=>true, send:()=> { calls++; } };
    root.localStorage.setItem = () => { throw new Error('quota'); };
    await expect(send(input)).rejects.toThrow('quota'); expect(calls).toBe(0);
    delete root.navigator.locks; await expect(send(input)).rejects.toThrow('current browser');
  });
});

const html = readFileSync(new URL('../src/dashboard/ui.html', import.meta.url), 'utf8');
const helpers = html.slice(html.indexOf('      let quickPublishDestinations = []'), html.indexOf('      async function quickPublish()'));
function uiHarness() {
  const nodes = new Map<string, any>();
  function node(id: string) { if (!nodes.has(id)) nodes.set(id, { value: '', style: {}, children: [], replaceChildren() { this.children=[]; }, append(...values: any[]) { this.children.push(...values); } }); return nodes.get(id); }
  node('quick-publish-text').value = 'Explicit test post';
  const sent: any[] = [], messages: string[] = [];
  const ctx: any = { document: {getElementById:node, createElement:()=>node('temp'+nodes.size), createTextNode:(s:string)=>s},
    // This extracted legacy fixture does not load the upload globals; ordinary-owned stays OFF.
    quickUploadConfig:null, activeKey:'id:key', selectedKeyRevision:1, dashboardConnections:[{id:'a',platform:'threads'},{id:'b',platform:'bluesky'}],
    picked:0, selectedQuickPublishConnection:()=>ctx.dashboardConnections[ctx.picked],
    quickPublishPlatform:(c:any)=>c?.platform, selectedQuickPublishPlatform:(c:any)=>c?.platform,
    providerLabel:(s:string)=>s, connectionLabel:(c:any)=>c.id, toast:(s:string)=>messages.push(s),
    updateQuickPublishTiming(){}, updateQuickPublishTarget(){}, updateQuickPublishButton(){}, showQuickPublishResult(){},
    quickPublishScheduleValue:()=>({ok:true,scheduledAt:null}), absoluteUrl:(s:string)=>s,
    confirmPlatformSlot:()=>true,confirmXUsage:()=>true,keyAuthHeaders:()=>({'x-api-key':ctx.activeKey}),
    API:'', loadStats(){},loadPosts(){}, quickPublishReceipt:(_p:any,p:any)=>({message:p.jobId}),messageFrom:(_e:any,s:string)=>s,
    window:{confirm:()=>true,SFPublishAttempts:{send:async({body,isCurrent}:any)=> { if (!isCurrent()) throw Error('scope'); sent.push(body); return sent.length===1?{payload:{ok:true,jobId:'one'}}:{message:'rejected safely'}; }}}, URL,
  };
  runInNewContext(helpers+'\nglobalThis.readTargets=()=>quickPublishDestinations;globalThis.resetTargets=()=>{quickPublishDestinations=[];};',ctx);
  return {ctx,node,sent,messages};
}
describe('concrete destination basket',()=> {
  it('selects two accounts, deduplicates exact targets, and returns individual results',async()=>{
    const {ctx,sent,node}=uiHarness();ctx.addQuickPublishDestination();ctx.addQuickPublishDestination();ctx.picked=1;ctx.addQuickPublishDestination();
    expect(ctx.readTargets()).toHaveLength(2);await ctx.publishSelectedDestinations();
    expect(sent.map(r=>r.connectionId)).toEqual(['a','b']);expect(sent[0].text).toBe('Explicit test post');
    expect(node('quick-publish-batch-results').children.map((r:any)=>r.textContent)).toEqual(['threads · a: one','bluesky · b: rejected safely']);
  });
  it('never sends unchecked destinations and requires TikTok privacy review',async()=>{
    const {ctx,sent,messages}=uiHarness();ctx.addQuickPublishDestination();ctx.picked=1;ctx.addQuickPublishDestination();ctx.readTargets()[0].selected=false;
    await ctx.publishSelectedDestinations();expect(sent).toHaveLength(1);expect(sent[0].connectionId).toBe('b');
    ctx.dashboardConnections.push({id:'t',platform:'tiktok'});ctx.picked=2;ctx.addQuickPublishDestination();expect(ctx.readTargets()).toHaveLength(2);expect(messages.at(-1)).toContain('privacy');
  });
  it('requires explicit Page and rejects unsupported video before sending',async()=>{
    const {ctx,node,sent,messages}=uiHarness();ctx.dashboardConnections=[{id:'meta',platform:'meta',pages:[{id:'page'}]}];ctx.addQuickPublishDestination();expect(ctx.readTargets()).toHaveLength(0);
    node('quick-publish-page').value='page';ctx.addQuickPublishDestination();expect(ctx.readTargets().map((t:any)=>t.request.platform)).toEqual(['facebook','instagram']);
    ctx.resetTargets();ctx.dashboardConnections=[{id:'li',platform:'linkedin'}];ctx.addQuickPublishDestination();node('quick-publish-media-url').value='https://example.com/test.mov';await ctx.publishSelectedDestinations();expect(sent).toHaveLength(0);expect(messages.at(-1)).toContain('requires an MP4 video URL');
  });
});

describe('ordered media URLs in the dashboard composer', () => {
  const urls = [
    'https://media.example.com/cover.jpg?campaign=fall',
    'https://media.example.com/detail.mov',
    'https://media.example.com/last.jpeg',
  ];
  const twentyUrls = Array.from({ length: 20 }, (_, index) => `https://media.example.com/${index}.jpg`);
  const single = html.slice(html.indexOf('      async function quickPublish()'), html.indexOf('      function publishErrorMessage'));
  const providers = ['threads', 'instagram', 'meta', 'discord'].map((id) => ({
    id,
    capabilities: { publishing: PUBLISHING_CONTRACTS[id as keyof typeof PUBLISHING_CONTRACTS] },
  }));

  it.each([
    { mediaUrls: urls, scheduledAt: null },
    { mediaUrls: twentyUrls, scheduledAt: '2026-11-28T19:00:00Z' },
    { mediaUrls: [urls[1]!], scheduledAt: '2026-11-28T19:00:00Z' },
  ])(
    'sends the complete ordered URL list and schedule from the single account composer',
    async ({ mediaUrls, scheduledAt }) => {
      const { ctx, node } = uiHarness();
      const request = vi.fn(async (_path: string, _init: RequestInit) =>
        Response.json({ ok: true, status: scheduledAt ? 'scheduled' : 'published', jobId: 'job' }),
      );
      Object.assign(ctx, {
        clearPublishingReviewReceiptActions() {}, publishingReviewMode: '',
        quickPublishScheduleValue: () => ({ ok: true, scheduledAt }), dashboardFetch: request,
      });
      ctx.window.SFPublishAttempts = harness().root.SFPublishAttempts;
      runInNewContext(single, ctx);
      node('quick-publish-media-url').value = mediaUrls.join('\n\n');
      await ctx.quickPublish();
      expect(request).toHaveBeenCalledTimes(1);
      const [path, init] = request.mock.calls[0]!;
      expect(path).toBe('/v1/publish');
      expect(JSON.parse(String(init.body))).toMatchObject({
        connectionId: 'a', platform: 'threads', mediaUrls, scheduledAt, retryPolicy: 'single-attempt',
      });
      expect(new Headers(init.headers).get('Idempotency-Key')).toMatch(/^sf-ui-[a-f0-9]{64}$/);
    },
  );

  it.each([{ mediaUrls: urls }, { mediaUrls: [urls[1]!] }])('blocks a second single publish after a media receipt is lost', async ({ mediaUrls }) => {
    const { ctx, node } = uiHarness();
    const request = vi.fn(async (_path: string, _init: RequestInit) => { throw Error('response lost'); });
    const showResult = vi.fn();
    Object.assign(ctx, {
      clearPublishingReviewReceiptActions() {}, dashboardFetch: request, showQuickPublishResult: showResult,
    });
    ctx.window.SFPublishAttempts = harness().root.SFPublishAttempts;
    runInNewContext(single, ctx);
    const draft = mediaUrls.join('\n');
    node('quick-publish-media-url').value = draft;
    await ctx.quickPublish();
    expect(showResult).toHaveBeenLastCalledWith(expect.stringContaining('Outcome unknown'), 'info');
    await ctx.quickPublish();
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(request.mock.calls[0]![1].body))).toMatchObject({ mediaUrls, retryPolicy: 'single-attempt' });
    expect(showResult).toHaveBeenLastCalledWith(expect.stringContaining('it was not sent again'), 'info');
    expect(node('quick-publish-media-url').value).toBe(draft);
  });

  it.each(['linkedin', 'bluesky'])('keeps a single %s MP4 behind the same one-attempt browser guard', async (platform) => {
    const { ctx, node } = uiHarness();
    const dashboardFetch = vi.fn(async (_path: string, _init: RequestInit) => { throw Error('response lost'); });
    ctx.dashboardConnections[0] = { id: 'a', platform, provider: platform };
    Object.assign(ctx, { clearPublishingReviewReceiptActions() {}, dashboardFetch });
    ctx.window.SFPublishAttempts = harness().root.SFPublishAttempts;
    runInNewContext(single, ctx);
    const video = 'https://media.example.com/video.mp4';
    node('quick-publish-media-url').value = video;
    await ctx.quickPublish();
    await ctx.quickPublish();
    expect(dashboardFetch).toHaveBeenCalledTimes(1);
    const init = dashboardFetch.mock.calls[0]![1];
    expect(JSON.parse(String(init.body))).toMatchObject({ platform, mediaUrls: [video], retryPolicy: 'single-attempt' });
    expect(new Headers(init.headers).get('Idempotency-Key')).toMatch(/^sf-ui-[a-f0-9]{64}$/);
  });

  it.each([false, true])('keeps the same 20 ordered URLs for Threads and native Instagram with guarded=%s', async (guarded) => {
    const { ctx, node, sent } = uiHarness();
    const mediaUrls = [...urls, ...twentyUrls.slice(0, 17)];
    ctx.loadQuickPublishMediaContracts(providers);
    ctx.dashboardConnections[1] = { id: 'ig', platform: 'instagram', provider: 'instagram' };
    ctx.addQuickPublishDestination();
    ctx.picked = 1;
    ctx.addQuickPublishDestination();
    ctx.window.confirm = vi.fn(() => true);
    const command = vi.fn((_body: unknown) => undefined);
    if (guarded) {
      ctx.window.SFPublishCommand = {};
      ctx.readQuickPublishCommandCapability = async () => ({ available: true });
      ctx.runGuardedQuickPublish = command;
    }
    node('quick-publish-media-url').value = mediaUrls.join('\n');
    await ctx.publishSelectedDestinations();
    expect(ctx.window.confirm.mock.calls[0][0]).toContain(mediaUrls.join('\n'));
    if (guarded) {
      expect(sent).toHaveLength(0);
      expect(command.mock.calls[0]?.[0]).toMatchObject({
        mediaUrls, targets: [{ platform: 'threads' }, { platform: 'instagram' }],
      });
    } else {
      expect(sent.map(({ platform, mediaUrls }) => ({ platform, mediaUrls }))).toEqual([
        { platform: 'threads', mediaUrls }, { platform: 'instagram', mediaUrls },
      ]);
    }
  });

  it.each([
    { second: null, media: [...twentyUrls, 'https://media.example.com/extra.jpg'], reason: 'threads accepts up to 20 URLs' },
    { second: 'meta', media: urls, reason: 'facebook accepts up to 1 URL' },
    { second: 'discord', media: urls, reason: 'Discord accepts image embeds' },
    { second: null, media: [urls[0], 'incomplete-url', urls[2]], reason: 'Media URL 2' },
    { second: 'instagram', media: [urls[0], 'https://media.example.com/detail.png'], reason: 'Instagram carousels require' },
  ])('rejects all destinations before confirming or sending when $reason', async ({ second, media, reason }) => {
    const { ctx, node, sent, messages } = uiHarness();
    ctx.loadQuickPublishMediaContracts(providers);
    ctx.addQuickPublishDestination();
    if (second) {
      ctx.dashboardConnections[1] = { id: 'second', platform: second, provider: second };
      ctx.picked = 1;
      if (second === 'meta') node('quick-publish-page').value = '123';
      ctx.addQuickPublishDestination();
    }
    ctx.window.confirm = vi.fn(() => true);
    const draft = media.join('\n');
    node('quick-publish-media-url').value = draft;
    await ctx.publishSelectedDestinations();
    expect(messages.at(-1)).toContain(reason);
    expect(ctx.window.confirm).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(node('quick-publish-media-url').value).toBe(draft);
  });
});


describe('multi-destination interruption and consent', () => {
  it('does not dispatch after the user cancels confirmation', async () => {
    const {ctx,sent}=uiHarness();ctx.addQuickPublishDestination();ctx.window.confirm=()=>false;
    await ctx.publishSelectedDestinations();expect(sent).toHaveLength(0);
  });
  it('stops remaining destinations and suppresses old results after a key change during dispatch', async () => {
    const {ctx,node}=uiHarness();ctx.addQuickPublishDestination();ctx.picked=1;ctx.addQuickPublishDestination();
    let finish: any;const calls: string[]=[];
    ctx.window.SFPublishAttempts.send=({body}:any)=> {calls.push(body.connectionId);return new Promise(resolve=>{finish=resolve;});};
    const pending=ctx.publishSelectedDestinations();
    expect(calls).toEqual(['a']);ctx.activeKey='id:other';ctx.selectedKeyRevision++;
    node('quick-publish-batch-results').replaceChildren();
    finish({payload:{ok:true,jobId:'old-account-job'}});await pending;
    expect(calls).toEqual(['a']);expect(node('quick-publish-batch-results').children).toEqual([]);
  });
  it('keeps an explicitly rejected attempt fenced after a browser reload', async () => {
    const first=harness();let calls=0;
    const input={scope:'id:key',body:{text:'same',connectionId:'a'},isCurrent:()=>true,send:async()=>{calls++;return {ok:false,json:async()=>({ok:false,error:{message:'provider rejected'}})};}};
    expect((await first.send(input)).message).toContain('provider rejected');
    const reload=harness(first.storage);expect((await reload.send(input)).message).toContain('not sent again');expect(calls).toBe(1);
  });
});

it('blocks single/multi concurrency and suppresses a single response after key switch', async () => {
  const {ctx,node,messages}=uiHarness();
  const single=html.slice(html.indexOf('      async function quickPublish()'),html.indexOf('      function publishErrorMessage'));
  let finish: any;let calls=0;
  Object.assign(ctx,{clearPublishingReviewReceiptActions(){},publishingReviewMode:'',showQuickPublishResult:(s:string)=>messages.push(s),dashboardFetch:()=>{calls++;return new Promise(resolve=>{finish=resolve;});}});
  runInNewContext(single,ctx);
  const first=ctx.quickPublish();expect(calls).toBe(1);
  ctx.addQuickPublishDestination();expect(ctx.readTargets()).toHaveLength(0);
  await ctx.quickPublish();await ctx.publishSelectedDestinations();expect(calls).toBe(1);
  ctx.activeKey='id:other';ctx.selectedKeyRevision++;
  finish({ok:true,json:async()=>({ok:true,jobId:'old-private-receipt'})});await first;
  expect(messages.join(' ')).not.toContain('old-private-receipt');
  expect(node('quick-publish-submit').disabled).toBe(false);
});

it('rechecks the busy guard after concurrent deferred key activation', async () => {
  const {ctx}=uiHarness();
  const single=html.slice(html.indexOf('      async function quickPublish()'),html.indexOf('      function publishErrorMessage'));
  ctx.activeKey='';const activations: Array<(value:boolean)=>void>=[];let finish:any;let calls=0;
  Object.assign(ctx,{ensureActiveKey:()=>new Promise(resolve=>activations.push(resolve)),clearPublishingReviewReceiptActions(){},publishingReviewMode:'',dashboardFetch:()=>{calls++;return new Promise(resolve=>{finish=resolve;});}});
  runInNewContext(single,ctx);
  const one=ctx.quickPublish(),two=ctx.quickPublish();expect(activations).toHaveLength(2);
  ctx.activeKey='id:key';activations[0](true);activations[1](true);
  await new Promise(resolve=>setTimeout(resolve,0));expect(calls).toBe(1);
  finish({ok:true,json:async()=>({ok:true,jobId:'only-one'})});await Promise.all([one,two]);expect(calls).toBe(1);
});

it('owned single-target media uses the durable attempt fence and never falls back to an unfenced send',async()=>{
 const {ctx}=uiHarness();const single=html.slice(html.indexOf('      async function quickPublish()'),html.indexOf('      function publishErrorMessage'));
 const bodies:any[]=[];let direct=0;
 Object.assign(ctx,{quickOwnedMedia:()=>[{id:'00000000-0000-4000-8000-000000000001',mime:'image/jpeg',bytes:100}],quickUploadedMediaValidation:()=>true,clearPublishingReviewReceiptActions(){},publishingReviewMode:'',dashboardFetch:()=>{direct++;throw Error('Must only send through fence');}});
 ctx.window.SFPublishAttempts.send=async(input:any)=>{bodies.push(input.body);return {message:'Already attempted. Not sent again.'};};runInNewContext(single,ctx);
 await ctx.quickPublish();expect(direct).toBe(0);expect(bodies).toHaveLength(1);expect(bodies[0].mediaAssetIds).toEqual(['00000000-0000-4000-8000-000000000001']);expect(bodies[0].mediaUrls).toEqual([]);expect(bodies[0].retryPolicy).toBe('single-attempt');
});
it('upload in progress or changed destination incompatibility prevents every publish dispatch',async()=>{
 const {ctx}=uiHarness();const single=html.slice(html.indexOf('      async function quickPublish()'),html.indexOf('      function publishErrorMessage'));
 let attempts=0;ctx.window.SFPublishAttempts.send=async()=>{attempts++;};Object.assign(ctx,{quickUploadBusy:true,quickOwnedMedia:()=>[{id:'asset'}],quickUploadedMediaValidation:()=>false});runInNewContext(single,ctx);
 await ctx.quickPublish();await ctx.publishSelectedDestinations();ctx.quickUploadBusy=false;await ctx.quickPublish();await ctx.publishSelectedDestinations();expect(attempts).toBe(0);
});
