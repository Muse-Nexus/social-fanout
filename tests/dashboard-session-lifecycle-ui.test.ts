import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
const html = readFileSync(new URL('../src/dashboard/ui.html', import.meta.url), 'utf8');
const between = (start: string, end: string) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const hold = between('      function dashboardIdentityCurrent(', '      // Local expiry is a status hint');
const lifecycle = between('      function installDashboardSessionLifecycle()', '      function dashboardRecoveryBusy()');
const refresh = between('      function dashboardRecoveryBusy()', '      async function validateDashboardSession()');
const recoverSession = between('      function clearStaleDashboardSessionState()', '      async function probeDashboardSession()');
const composerHasDraft = between('      function publishingComposerHasDraft()', '      function ownerDraftKey()');
const guardedFetch = between('      async function dashboardFetch(', '      // Share only concurrent GETs');
const headers = between('      function keyAuthHeaders(', '      function activeOwnedKeyId(');
const labels = between('      function postTestStorageKey()', '      function renderPostReviewFeed()');
const probe = between('      async function probeDashboardSession()', '      function dashboardIdentityCurrent(');
function events() {
  const handlers = new Map<string, Set<Function>>();
  return {
    addEventListener(name: string, fn: Function) { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name)!.add(fn); },
    removeEventListener(name: string, fn: Function) { handlers.get(name)?.delete(fn); },
    emit(name: string, value = {}) { for (const fn of handlers.get(name) || []) fn(value); },
    count(name: string) { return handlers.get(name)?.size || 0; },
  };
}
function fixture() {
  let now = 100_000, nextTimer = 0;
  const store = new Map<string, string>([['spa_sb_token','old'],['spa_sb_exp','102'],['spa_sb_email','owner@example.test']]);
  const localStorage = { getItem: vi.fn((key: string) => store.get(key) || null), setItem: vi.fn((key: string, value: string) => store.set(key,value)), removeItem: vi.fn((key: string) => store.delete(key)) };
  const nodes = new Map<string, any>(['dashboard-session-notice','dashboard-session-message','user-chip','dashboard-session-draft-error','dashboard-session-draft-copy','dashboard-session-discard'].map(id => [id,{hidden:true,textContent:'',style:{}}]));
  const workspace={id:'workspace',tagName:'DIV',style:{},hidden:false,inert:false}; const window = {...events(), confirm: vi.fn((_message: string) => true)}, document = { ...events(), body:{children:[{id:'dashboard-session-notice',tagName:'DIV'},workspace]}, visibilityState: 'visible', getElementById: (id: string) => nodes.get(id) || null };
  const timers = new Map<number,{fn:Function,at:number}>();
  const nativeDashboardFetch = vi.fn();
  const api = new Function('env', `
    const {window, document, localStorage, setTimeout, clearTimeout, Date, nativeDashboardFetch}=env;
    const API='';let dashboardSessionRecoveryStarted=false,dashboardSessionValidation=null,dashboardSessionValidationToken='',dashboardSessionRejectedToken='',dashboardSessionLifecycleDispose=null,dashboardDraftReady=false,dashboardIdentityHeld=false,dashboardSessionOwner=null;
    let activeKey='id:key',selectedKeyRevision=0,accountInventoryRequest=0,postInventoryRequest=0,statsInventoryRequest=0,keyInventoryRequest=0,providerInventoryRequest=0,publishingKeyCountsRequest=0;
    let pendingOAuthKey='',quickUploadBusy=false,quickPublishBatchBusy=false,quickPublishCommandActionBusy=false,quickFirstCommentActionBusy=false,tikTokPublishPending=false,activationRequestPending=false;
    const jwtPayload=token=>token==='old'?{exp:102,sub:'owner-a'}:token==='new'?{exp:200,sub:'owner-a'}:token==='other'?{exp:200,sub:'owner-b'}:null;
    let saved=0,recovered=0;const messages=[];
    const toast=message=>messages.push(message);
    const savePublishingDraft=()=>{saved++;env.save?.();};
    const publishingDraftFields={text:'quick-publish-text',mediaUrl:'quick-publish-media-url',timing:'quick-publish-timing',scheduledAt:'quick-publish-scheduled-at'};
    const postReviewState={posts:[{jobId:'old-job'}]},activePostFlightJobId='';const isPrivateValidationPost=()=>false,renderPostReviewFeed=()=>{},renderPostFlightDeck=()=>{};
    const currentDashboardReturnToPath=()=>'/dashboard?draft=public', clearDashboardSessionCookie=()=>{document.cookie='expired';};
    window.location={replace:url=>{window.recoveredUrl=url;recovered++;}};
    ${composerHasDraft}\n${recoverSession}
    ${probe}\n${hold}\n${lifecycle}\n${refresh}\n${guardedFetch}\n${headers}\n${labels}
    return {install:installDashboardSessionLifecycle,refresh:refreshDashboardSignIn,withoutSaving:refreshDashboardWithoutSaving,probe:probeDashboardSession,fetch:dashboardFetch,headers:keyAuthHeaders,labelKey:postTestStorageKey,label:setPostTestLabel,
      ready:()=>{dashboardDraftReady=true;},busy:value=>{quickUploadBusy=value;},
      state:()=>({saved,recovered,messages}),identity:()=>({held:dashboardIdentityHeld,activeKey,revision:selectedKeyRevision}),get recovery(){return dashboardSessionRecoveryStarted;}};
  `)({window,document,localStorage,nativeDashboardFetch,setTimeout:(fn:Function,ms:number)=>{const id=++nextTimer;timers.set(id,{fn,at:now+ms});return id;},clearTimeout:(id:number)=>timers.delete(id),Date:{now:()=>now},save:()=>{}});
  return {api,store,localStorage,nodes,window,document,workspace,timers,nativeDashboardFetch,advance(ms:number){now+=ms;for(const [id,t] of [...timers])if(t.at<=now){timers.delete(id);t.fn();}},setNow(value:number){now=value;}};
}
describe('dashboard session lifecycle status', () => {
  it('shows expiry while idle without navigating, deleting storage or making requests', () => {
    const f=fixture();f.api.install();expect(f.nodes.get('dashboard-session-notice').hidden).toBe(true);
    f.advance(2000);expect(f.nodes.get('dashboard-session-notice').hidden).toBe(false);
    expect(f.nodes.get('user-chip').textContent).toBe('Sign-in needs refreshing');
    expect(f.api.state().recovered).toBe(0);expect(f.nativeDashboardFetch).not.toHaveBeenCalled();
    expect(f.localStorage.setItem).not.toHaveBeenCalled();expect(f.localStorage.removeItem).not.toHaveBeenCalled();
  });
  it('checks focus, visibility and page resume after background expiry', () => {
    const f=fixture();f.api.install();f.window.emit('pagehide');expect(f.timers.size).toBe(0);
    f.setNow(103000);f.document.visibilityState='hidden';f.document.emit('visibilitychange');expect(f.nodes.get('dashboard-session-notice').hidden).toBe(true);
    f.document.visibilityState='visible';f.document.emit('visibilitychange');expect(f.nodes.get('dashboard-session-notice').hidden).toBe(false);
    f.store.set('spa_sb_token','new');f.window.emit('pageshow');expect(f.nodes.get('dashboard-session-notice').hidden).toBe(true);
    f.store.set('spa_sb_token','old');f.window.emit('focus');expect(f.nodes.get('dashboard-session-notice').hidden).toBe(false);
  });
  it('binds callbacks to current state and clears stale notices after token rotation', () => {
    const f=fixture();f.api.install();const old=[...f.timers.values()][0].fn;
    f.advance(2000);f.store.set('spa_sb_token','new');f.store.set('spa_sb_email','new-owner@example.test');f.window.emit('storage',{key:'spa_sb_token'});
    old();expect(f.nodes.get('dashboard-session-notice').hidden).toBe(true);
    expect(f.nodes.get('user-chip').textContent).toBe('👤 new-owner@example.test');expect(f.timers.size).toBe(1);
  });
  it('has one installation and ignores callbacks after disposal', () => {
    const f=fixture();const stop=f.api.install();expect(f.api.install()).toBe(stop);expect(f.window.count('focus')).toBe(1);expect(f.timers.size).toBe(1);
    const pending=[...f.timers.values()][0].fn;stop();f.setNow(103000);pending();f.window.emit('focus');
    expect(f.timers.size).toBe(0);expect(f.nodes.get('dashboard-session-notice').hidden).toBe(true);expect(f.window.count('focus')).toBe(0);
  });
  it('does not treat an offline browser as authority to sign out', () => {
    const f=fixture();f.api.install();f.window.emit('offline');f.window.emit('focus');expect(f.api.state().recovered).toBe(0);expect(f.nativeDashboardFetch).not.toHaveBeenCalled();
  });
  it('only explicit refresh saves an initialized draft and recovers once', () => {
    const f=fixture();f.api.install();f.advance(2000);expect(f.api.state().saved).toBe(0);
    f.api.ready();f.api.refresh();f.api.refresh();expect(f.api.state()).toMatchObject({saved:1,recovered:1});
    expect(f.nativeDashboardFetch).not.toHaveBeenCalled();
  });
  it('does not overwrite a not-yet-restored draft and refuses refresh during an upload', () => {
    const f=fixture();f.api.busy(true);f.api.refresh();expect(f.api.state()).toMatchObject({saved:0,recovered:0});
    f.api.busy(false);f.api.refresh();expect(f.api.state()).toMatchObject({saved:0,recovered:1});
  });
  it('leaves the page intact if saving the draft reports failure', () => {
    const f=fixture();f.api.ready();f.nodes.set('publishing-storage-warning',{});f.api.refresh();expect(f.api.state()).toMatchObject({saved:1,recovered:0});
  });
});
describe('session probes cannot invalidate a newer session', () => {
  it('keeps an initialized draft and pending work on the page after a confirmed server rejection', async () => {
    const f=fixture();f.api.install();f.api.ready();f.api.busy(true);
    f.nodes.set('quick-publish-text',{value:'Untouched template draft'});
    f.nativeDashboardFetch.mockResolvedValue({ok:false,status:401});
    const response=await f.api.fetch('/dashboard/api/posts');
    expect(response.status).toBe(401);expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(2);
    expect(f.api.state()).toMatchObject({saved:0,recovered:0});
    expect(f.nodes.get('quick-publish-text').value).toBe('Untouched template draft');
    expect(f.nodes.get('dashboard-session-message').textContent).toContain('Cached views may be out of date');
    f.window.emit('focus');expect(f.nodes.get('dashboard-session-notice').hidden).toBe(false);
    f.store.set('spa_sb_token','new');f.window.emit('storage',{key:'spa_sb_token'});
    expect(f.nodes.get('dashboard-session-notice').hidden).toBe(true);
    expect(f.api.state()).toMatchObject({saved:0,recovered:0});
    expect(f.localStorage.removeItem).not.toHaveBeenCalled();
  });
  it('does not attach an old server rejection to a renewed same-owner token', async () => {
    const f=fixture();f.api.install();let finish!:(value:unknown)=>void;
    f.nativeDashboardFetch.mockResolvedValueOnce({ok:false,status:401}).mockImplementationOnce(()=>new Promise(resolve=>finish=resolve));
    const read=f.api.fetch('/dashboard/api/posts');
    await Promise.resolve();expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(2);
    f.store.set('spa_sb_token','new');finish({ok:false,status:401});await read;
    f.window.emit('focus');expect(f.nodes.get('dashboard-session-notice').hidden).toBe(true);
    expect(f.api.state().recovered).toBe(0);
  });
  it('retains an already-sent mutation response when sign-in storage fails after dispatch', async () => {
    const f=fixture();f.api.install();const response={ok:false,status:401};
    f.nativeDashboardFetch.mockImplementationOnce(async()=>{
      f.localStorage.getItem.mockImplementation(()=>{throw new Error('Storage unavailable');});
      return response;
    });
    expect(await f.api.fetch('/v1/publish',{method:'POST'})).toBe(response);
    expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(1);
    expect(f.api.identity().held).toBe(true);
    expect(f.nodes.get('dashboard-session-message').textContent).toContain('Nothing will be resent');
    expect(f.api.state().recovered).toBe(0);
  });

  it('ignores an old 401 after token rotation and deduplicates only the same token', async () => {
    const f=fixture();let finishOld!:(value:unknown)=>void;let finishNew!:(value:unknown)=>void;
    f.nativeDashboardFetch.mockImplementationOnce(()=>new Promise(resolve=>finishOld=resolve)).mockImplementationOnce(()=>new Promise(resolve=>finishNew=resolve));
    const old=f.api.probe(),oldTwin=f.api.probe();expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(1);
    f.store.set('spa_sb_token','new');const fresh=f.api.probe();expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(2);
    finishOld({ok:false,status:401});expect(await old).toBeUndefined();expect(await oldTwin).toBeUndefined();
    const freshTwin=f.api.probe();expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(2);
    finishNew({ok:true,status:200});expect(await fresh).toBe(true);expect(await freshTwin).toBe(true);
  });
  it.each([403,429,500,503])('does not force sign-out on HTTP %i', async status => {
    const f=fixture();f.nativeDashboardFetch.mockResolvedValue({ok:false,status});expect(await f.api.probe()).toBeUndefined();
  });
  it('handles offline reads as unknown but a current 401 as expired', async () => {
    const f=fixture();f.nativeDashboardFetch.mockRejectedValueOnce(new Error('offline'));expect(await f.api.probe()).toBeUndefined();
    f.nativeDashboardFetch.mockResolvedValueOnce({ok:false,status:401});expect(await f.api.probe()).toBe(false);
  });
});
describe('session wiring and draft boundaries', () => {
  it('installs after draft listeners and marks restoration complete only after applyStartHandoff', () => {
    expect(html.indexOf('installDashboardSessionLifecycle();')).toBeGreaterThan(html.indexOf('installPublishingDraftListeners();'));
    expect(html).toContain('applyStartHandoff();\n          dashboardDraftReady = true;');
    expect(refresh).toContain('if (dashboardDraftReady)');expect(refresh).toContain('savePublishingDraft()');
    expect(lifecycle).not.toMatch(/fetch\(|beginDashboardSessionRecovery\(|location\.|removeItem\(|setItem\(|publish\(|replay/i);
  });
  it('keeps passive recovery separate from full sign-out and preserves durable drafts/receipts', () => {
    const source=between('      function clearStaleDashboardSessionState()', '      function beginDashboardSessionRecovery');
    expect(source).not.toMatch(/sf_publish_draft|sf_start|pf_post_tests|publishing.attempt|publish.command|key.startsWith\("sb-/);
    expect(source).toContain('!selectedKey.startsWith("id:")');
  });
  it('uses HTTP success for health instead of equating any response with API online', () => {
    const source=between('      async function checkHealth()', '      function messageFrom');
    expect(source).toContain('if (!response.ok) throw new Error("Health check failed")');expect(source).toContain('nativeDashboardFetch(API + "/health")');
  });
});

describe('explicit recovery preserves programmatically populated drafts', () => {
  it.each(['template','clone','compose handoff'])('captures untouched %s values before same-owner recovery', kind => {
    const values = {text:`${kind} draft`,mediaUrl:'https://example.test/media.png',timing:'schedule',scheduledAt:'2026-11-06T12:30'};
    const store=new Map<string,string>([['spa_sb_token','old'],['spa_sb_exp','102'],['spa_sb_email','owner@example.test'],['spa_key','id:key'],['sb-project-auth-token','managed-session'],['pf_post_tests_v1:owner-a','a'],['pf_post_tests_v1:owner-b','b'],['sf_publish_attempt_v1','fence'],['sf_start_v1',JSON.stringify({version:1,savedAt:1,text:'earlier draft'})]]);
    const fields={text:'quick-publish-text',mediaUrl:'quick-publish-media-url',timing:'quick-publish-timing',scheduledAt:'quick-publish-scheduled-at'};
    const nodes=new Map<string,any>(Object.entries(fields).map(([name,id])=>[id,{value:values[name as keyof typeof values]}]));
    nodes.set('quick-publish-scheduled-wrap',{style:{}});
    const savedSource=between('      function savePublishingDraft()', '      function showPublishingStorageWarning()');
    const readSource=between('      function ownerDraftKey()', '      let publishingDraftListenersInstalled');
    const restoreSource=between('      function applyStartHandoff()', '      let connectedSet');
    const clearSource=between('      function clearStaleDashboardSessionState()', '      async function probeDashboardSession()');
    let redirects=0;
    const result=new Function('env',`
      const {store,nodes,fields,onRedirect}=env;
      const localStorage={getItem:key=>store.get(key)||null,setItem:(key,value)=>store.set(key,value),removeItem:key=>store.delete(key)};
      const document={getElementById:id=>nodes.get(id)||null};
      const window={location:{replace:onRedirect}};
      const PUBLISH_DRAFT_KEY='sf_publish_draft_v1',START_HANDOFF_KEY='sf_start_v1',PUBLIC_DRAFT_KEY='sf_public_publish_draft_v1',publishingDraftFields=fields,PLATFORMS=[];
      const dashboardParams=new URLSearchParams(),dashboardSessionOwner='owner-a';
      const dashboardIdentityCurrent=()=>['old','renewed-a'].includes(localStorage.getItem('spa_sb_token'));let dashboardIdentityHeld=false;
      let activeKey='id:key',dashboardSessionRecoveryStarted=false,dashboardDraftReady=true,publishingDraftEdited=false,startHandoff=null,composeHandoff=null;
      const pendingOAuthKey='',quickUploadBusy=false,quickPublishBatchBusy=false,quickPublishCommandActionBusy=false,quickFirstCommentActionBusy=false,tikTokPublishPending=false,activationRequestPending=false;
      const clearDashboardSessionCookie=()=>{},currentDashboardReturnToPath=()=>'/dashboard',toast=()=>{},updateQuickPublishButton=()=>{},updateXTextMeter=()=>{},renderStartHandoff=()=>{},showPublishingStorageWarning=()=>{throw Error('storage failed')};
      ${readSource}\n${savedSource}\n${clearSource}\n${refresh}\n${restoreSource}
      refreshDashboardSignIn();
      const clearedBeforeLogin=!store.has('spa_sb_token');
      store.set('spa_sb_token','renewed-a');
      for(const node of nodes.values())if('value' in node)node.value='';
      publishingDraftEdited=false;applyStartHandoff();
      return {clearedBeforeLogin,restored:Object.fromEntries(Object.entries(fields).map(([field,id])=>[field,nodes.get(id).value]))};
    `)({store,nodes,fields,onRedirect:()=>redirects++});
    expect(result.restored).toEqual(values);expect(redirects).toBe(1);
    expect(store.get('spa_key')).toBe('id:key');expect(result.clearedBeforeLogin).toBe(true);
    expect(JSON.parse(store.get('sf_publish_draft_v1:owner-a')!)).toMatchObject(values);
    expect(store.has('sf_publish_draft_v1')).toBe(false);
    expect(store.get('sb-project-auth-token')).toBe('managed-session');
    expect(store.get('pf_post_tests_v1:owner-a')).toBe('a');expect(store.get('pf_post_tests_v1:owner-b')).toBe('b');expect(store.get('sf_publish_attempt_v1')).toBe('fence');expect(store.has('sf_start_v1')).toBe(true);
  });
});

describe('identity-change hold', () => {
  it.each(['other','unverifiable',''])('holds cached views and labels after token changes to %s', token => {
    const f=fixture();f.store.set('pf_post_tests_v1:owner-a','{"old-job":{"kind":"owner_marked_test"}}');f.store.set('spa_key','id:key');
    f.api.install();f.store.set('spa_sb_token',token);f.window.emit('storage',{key:'spa_sb_token'});
    expect(f.api.identity()).toEqual({held:true,activeKey:'',revision:1});
    expect(f.workspace).toMatchObject({hidden:true,inert:true,style:{display:'none'}});
    expect(f.nodes.get('dashboard-session-notice').hidden).toBe(false);expect(f.nodes.get('user-chip').textContent).toBe('Account needs verification');
    expect(f.api.labelKey()).toBe('');f.api.label('old-job',true);expect(f.store.has('pf_post_tests_v1:owner-b')).toBe(false);
    expect(f.store.get('pf_post_tests_v1:owner-a')).toContain('old-job');expect(f.store.get('spa_key')).toBe('id:key');
    expect(f.localStorage.removeItem).not.toHaveBeenCalled();expect(f.localStorage.setItem).not.toHaveBeenCalled();
    expect(()=>f.api.headers()).toThrow('Account changed');expect(f.api.state().recovered).toBe(0);
    f.store.set('spa_sb_token','new');f.window.emit('focus');expect(f.api.identity().held).toBe(true);
  });
  it('invalidates delayed reads and blocks new authenticated requests without losing sent mutation responses', async () => {
    const f=fixture();f.api.install();let finishRead!:(value:unknown)=>void,finishWrite!:(value:unknown)=>void;
    f.nativeDashboardFetch.mockImplementationOnce(()=>new Promise(resolve=>finishRead=resolve)).mockImplementationOnce(()=>new Promise(resolve=>finishWrite=resolve));
    const read=f.api.fetch('/dashboard/api/api-keys'),write=f.api.fetch('/v1/publish',{method:'POST'});
    f.store.set('spa_sb_token','other');f.window.emit('storage',{key:'spa_sb_token'});
    finishRead({ok:true,status:200});await expect(read).rejects.toThrow('Account changed');
    const receipt={ok:true,status:200};finishWrite(receipt);expect(await write).toBe(receipt);
    await expect(f.api.fetch('/v1/publish',{method:'POST'})).rejects.toThrow('Account changed');expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(2);
    expect(f.api.state().recovered).toBe(0);
  });
  it('same-owner renewal clears expiry without holding account views', () => {
    const f=fixture();f.api.install();f.advance(2000);f.store.set('spa_sb_token','new');f.window.emit('storage',{key:'spa_sb_token'});
    expect(f.api.identity()).toEqual({held:false,activeKey:'id:key',revision:0});expect(f.workspace.hidden).toBe(false);expect(f.nodes.get('dashboard-session-notice').hidden).toBe(true);
  });
});

describe('identity hold remains recoverable without clearing uncertain attempts', () => {
  it('keeps the new account’s draft, session and pending work when the old tab cancels or leaves', () => {
    const f = fixture();
    f.api.install();
    f.api.ready();
    f.nodes.set('quick-publish-text', {value: 'Unsent text from account A'});
    f.store.set('spa_sb_token', 'other');
    f.store.set('spa_sb_email', 'b@example.test');
    f.store.set('sf_publish_draft_v1', 'Existing draft of unknown ownership');
    f.store.set('sf_publish_draft_v1:owner-b', 'Account B draft');
    f.store.set('spa_key', 'id:key-b');
    f.store.set('pf_pending_checkout_session', 'pending-b');
    f.store.set('sf_publish_attempt_v1', 'uncertain-attempt-b');
    const before = new Map(f.store);
    // Refresh can be clicked before the browser delivers the storage event.
    f.api.refresh();
    expect(f.api.identity().held).toBe(true);
    expect(f.nodes.get('dashboard-session-draft-error').textContent).toContain('previous sign-in');
    expect(f.nodes.get('dashboard-session-draft-copy').value).toContain('Unsent text from account A');
    f.window.confirm.mockReturnValueOnce(false);
    f.api.withoutSaving();
    expect(f.api.state()).toMatchObject({saved: 0, recovered: 0});
    expect(f.store).toEqual(before);
    f.api.withoutSaving();
    expect(f.api.state()).toMatchObject({saved: 0, recovered: 1});
    expect(f.window).toHaveProperty('recoveredUrl', '/login?next=%2Fdashboard');
    expect(f.store).toEqual(before);
    expect(f.localStorage.removeItem).not.toHaveBeenCalled();
    expect(f.document).not.toHaveProperty('cookie');
    expect(f.nativeDashboardFetch).not.toHaveBeenCalled();
  });
  it('preserves the replacement session if the account changes during confirmation', () => {
    const f = fixture();
    f.api.install();
    f.api.ready();
    f.nodes.set('publishing-storage-warning', {});
    f.api.refresh();
    f.window.confirm.mockImplementationOnce(() => {
      f.store.set('spa_sb_token', 'other');
      f.store.set('pf_pending_api_key_id', 'new-account-key');
      return true;
    });
    f.api.withoutSaving();
    expect(f.api.identity().held).toBe(true);
    expect(f.api.state().recovered).toBe(1);
    expect(f.store.get('spa_sb_token')).toBe('other');
    expect(f.store.get('pf_pending_api_key_id')).toBe('new-account-key');
    expect(f.localStorage.removeItem).not.toHaveBeenCalled();
  });
  it('owner guards stop old labels and new requests even before a storage event', async () => {
    const f=fixture();f.api.install();f.store.set('spa_sb_token','other');
    f.api.label('old-job',true);expect(f.store.has('pf_post_tests_v1:owner-b')).toBe(false);expect(f.api.identity().held).toBe(true);
    await expect(f.api.fetch('/v1/publish',{method:'POST'})).rejects.toThrow('Account changed');expect(f.nativeDashboardFetch).not.toHaveBeenCalled();
  });
  it('explicit held recovery does not deadlock on an obsolete busy flag', () => {
    const f=fixture();f.store.set('command-attempt','unchanged');f.api.install();f.api.busy(true);f.store.set('spa_sb_token','other');f.window.emit('storage',{key:'spa_sb_token'});
    f.window.confirm.mockReturnValueOnce(false);f.api.refresh();expect(f.api.state().recovered).toBe(0);
    f.api.refresh();expect(f.api.state().recovered).toBe(1);expect(f.window.confirm.mock.calls[0][0]).toContain('will not cancel or resend');
    expect(f.store.get('command-attempt')).toBe('unchanged');expect(f.nativeDashboardFetch).not.toHaveBeenCalled();
  });
  it('shows a copyable draft outside held views and requires confirmation to leave without saving', () => {
    const f=fixture();f.api.install();f.api.ready();f.api.busy(true);f.nodes.set('quick-publish-text',{value:'Unsaved customer draft'});f.nodes.set('quick-publish-media-url',{value:'https://example.test/image.png'});f.nodes.set('quick-publish-timing',{value:'schedule'});f.nodes.set('quick-publish-scheduled-at',{value:'2026-11-07T12:00'});f.nodes.set('publishing-storage-warning',{});f.store.set('command-attempt','kept');
    f.store.set('spa_sb_token','other');f.window.emit('storage',{key:'spa_sb_token'});f.api.refresh();
    expect(f.api.state().recovered).toBe(0);expect(f.workspace.hidden).toBe(true);expect(f.nodes.get('dashboard-session-notice').hidden).toBe(false);
    expect(f.nodes.get('dashboard-session-draft-error').hidden).toBe(false);expect(f.nodes.get('dashboard-session-draft-copy').value).toContain('Unsaved customer draft');expect(f.nodes.get('dashboard-session-draft-copy').value).toContain('2026-11-07T12:00');
    f.window.confirm.mockReturnValueOnce(false);f.api.withoutSaving();expect(f.api.state().recovered).toBe(0);
    f.api.withoutSaving();expect(f.api.state().recovered).toBe(1);expect(f.store.get('command-attempt')).toBe('kept');expect(f.nativeDashboardFetch).not.toHaveBeenCalled();
  });
});

it('holds cached views when browser storage cannot verify identity', () => {
  const f=fixture();f.api.install();f.localStorage.getItem.mockImplementation(()=>{throw new Error('storage blocked');});f.window.emit('focus');
  expect(f.api.identity().held).toBe(true);expect(f.workspace.hidden).toBe(true);expect(f.nodes.get('dashboard-session-notice').hidden).toBe(false);expect(f.api.state().recovered).toBe(0);
});

it('keeps recovery-only controls hidden despite the shared button display rule', () => {
  expect(html).toContain('#dashboard-session-discard[hidden],');
  expect(html).toContain('#dashboard-session-draft-copy[hidden],');
  expect(html).toContain('aria-label="Copy unsaved publishing draft" readonly hidden');
});

describe('exact token snapshots and confirmation boundaries', () => {
  function rotateBetweenReads(f: ReturnType<typeof fixture>) {
    let reads=0;
    f.localStorage.getItem.mockImplementation(key=>key==='spa_sb_token'?(reads++===0?'old':'other'):f.store.get(key)||null);
  }
  it('builds headers from the same snapshot it validated, never a second owner token', async () => {
    const f=fixture();f.api.install();rotateBetweenReads(f);
    expect(f.api.headers().Authorization).toBe('Bearer old');
    await expect(f.api.fetch('/v1/publish',{method:'POST'})).rejects.toThrow('Account changed');expect(f.nativeDashboardFetch).not.toHaveBeenCalled();
  });
  it('probes the exact validated snapshot and ignores its result after rotation', async () => {
    const f=fixture();f.api.install();rotateBetweenReads(f);f.nativeDashboardFetch.mockResolvedValue({ok:true,status:200});
    expect(await f.api.probe()).toBeUndefined();expect(f.nativeDashboardFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer old');
  });
  it('derives the label key from the validated snapshot without reading another owner', () => {
    const f=fixture();f.api.install();rotateBetweenReads(f);expect(f.api.labelKey()).toBe('pf_post_tests_v1:owner-a');f.api.label('old-job',true);expect(f.localStorage.setItem).not.toHaveBeenCalled();
  });
  it('leaves both owners labels intact when identity changes inside confirmation', () => {
    const f=fixture();f.api.install();const labels='{"kept":{"kind":"owner_marked_test","markedAt":"2026-11-01"}}';f.store.set('pf_post_tests_v1:owner-a',labels);f.store.set('pf_post_tests_v1:owner-b','{"other":true}');
    f.window.confirm.mockImplementationOnce(()=>{f.store.set('spa_sb_token','other');return true;});f.api.label('old-job',true);
    expect(f.api.identity().held).toBe(true);expect(f.store.get('pf_post_tests_v1:owner-a')).toBe(labels);expect(f.store.get('pf_post_tests_v1:owner-b')).toBe('{"other":true}');expect(f.localStorage.setItem).not.toHaveBeenCalled();
  });
});

describe('central request credential binding', () => {
  it.each(['object','headers','tuples','request'])('rejects another owner Bearer supplied as %s before dispatch', async kind => {
    const f=fixture();f.api.install();let input:any='/dashboard/api/api-keys',init:any;
    if(kind==='request')input=new Request('https://example.test/dashboard/api/api-keys',{headers:{Authorization:'Bearer other'}});
    else init={headers:kind==='headers'?new Headers({'aUtHoRiZaTiOn':'Bearer other'}):kind==='tuples'?[['authorization','Bearer other']]:{AUTHORIZATION:'Bearer other'}};
    await expect(f.api.fetch(input,init)).rejects.toThrow('Account changed');expect(f.nativeDashboardFetch).not.toHaveBeenCalled();expect(f.store.get('spa_sb_token')).toBe('old');
  });
  it('allows same-owner stale/rotated credentials and requests without Authorization', async () => {
    const f=fixture();f.api.install();f.store.set('spa_sb_token','new');f.nativeDashboardFetch.mockResolvedValue({ok:true,status:200});
    await f.api.fetch('/dashboard/api/api-keys',{headers:{Authorization:'Bearer old'}});await f.api.fetch('/v1/config',{headers:{'x-api-key':'synthetic-legacy'}});expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(2);expect(f.api.identity().held).toBe(false);
  });
  it('honors an explicit init.headers override instead of a Request object old header', async () => {
    const f=fixture();f.api.install();f.nativeDashboardFetch.mockResolvedValue({ok:true,status:200});
    await f.api.fetch(new Request('https://example.test/read',{headers:{Authorization:'Bearer other'}}),{headers:{Authorization:'Bearer old'}});expect(f.nativeDashboardFetch).toHaveBeenCalledTimes(1);
  });
});
