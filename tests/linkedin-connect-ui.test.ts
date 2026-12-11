import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const html = readFileSync(new URL('../src/dashboard/ui.html', import.meta.url), 'utf8');
function between(start: string, end: string) {
  const from = html.indexOf(start), to = html.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error('Missing dashboard function');
  return html.slice(from, to);
}
type Result = { type: string; provider: string; ok: boolean; connectionId?: string; oauthAttemptId?: string; message?: string };
function harness(options: { approved?: boolean; blocked?: boolean; recorded?: boolean } = {}) {
  const source = [
    between('function linkedinReviewButton', 'function linkedinReconnectButton'),
    between('async function openOAuthPopup', 'function enableInstagramComments'),
    between('function unlockPublishingKeyAfterOAuth', 'function oauthResultId'),
    between('function oauthResultId', 'function publishOAuthResult'),
    between('async function handleOAuthResult', 'window.addEventListener("message"'),
  ].join('\n');
  return new Function('options', `
    const API='';let activeKey='id:fixture-a',accountInventoryLoading=false,publishingKeySwitchPending=false,publishingKeyCreationPending=false,selectedKeyRevision=1;
    let pendingOAuthKey='',pendingOAuthPopup=null,pendingPinterestReconnect=null,pendingLinkedInReview=null,pendingLinkedInReviewConsent=null,pendingMetaOAuth=null,pendingConnectChain=null,pendingOAuthSuccessSection='accounts',lastOAuthResultId='';
    const dashboardConnections=[{id:'fixture-page',provider:'linkedin-pages',status:'active',linkedinPageReadPermissions:options.recorded?'recorded':'not_recorded',scopes:['rw_organization_admin','w_organization_social']}];
    const events=[],requests=[],popups=[];
    const dialog={open:false,showModal(){this.open=true;events.push('review')},close(){this.open=false;events.push('dismiss-review')}};
    const error={hidden:true,textContent:''},page={textContent:''};
    const document={getElementById(id){return id==='linkedin-review-consent'?dialog:id.endsWith('-error')?error:page}};
    const esc=s=>s;

    const window={open(){events.push('open');if(options.blocked)return null;const p={closed:false,location:{href:''},close(){p.closed=true;events.push('close')}};popups.push(p);return p;}};
    const confirm=()=>{throw Error('Native confirm must not be used')},toast=message=>events.push('toast:'+message),messageFrom=(e,f)=>e?.message||f;
    const renderPublishingKeyControl=()=>{},renderPlatformGrid=()=>{},providerLabel=p=>p,selectSection=()=>{},loadAccounts=()=>events.push('load'),loadStats=()=>{};
    const dashboardReturnToPath=()=>'/dashboard/setup',keyAuthHeaders=()=>({'x-api-key':activeKey}),claimOAuthConnection=async()=>events.push('claim');
    const dashboardFetch=(url,init)=>new Promise(resolve=>requests.push({url,key:init.headers['x-api-key'],respond(ok=true,attempt='a'.repeat(32)){resolve({ok,json:async()=>ok?{authorizationUrl:'https://synthetic.invalid/consent',oauthAttemptId:attempt}:{error:{message:'Synthetic start denied'}}})}}));
    ${source}
    return {events,requests,popups,dialog,error,review:()=>reconnectLinkedInReview('fixture-page'),allow:allowLinkedInReviewConsent,cancelConsent:cancelLinkedInReviewConsent,markup:()=>linkedinReviewButton(dashboardConnections[0]),setBlocked(value){options.blocked=value},changeProvider(){dashboardConnections[0].provider='linkedin'},start(){reconnectLinkedInReview('fixture-page');if(options.approved===false)cancelLinkedInReviewConsent();else allowLinkedInReviewConsent()},result:handleOAuthResult,cancel:cancelPendingOAuth,changeKey(value){activeKey=value;selectedKeyRevision++},state:()=>({key:pendingOAuthKey,popup:pendingOAuthPopup,attempt:pendingLinkedInReview?.oauthAttemptId})};
  `)(options) as {
    events: string[];
    requests: Array<{ url: string; key: string; respond(ok?: boolean, attempt?: string | null): void }>;
    popups: Array<{ closed: boolean; location: { href: string }; close(): void }>;
    dialog: { open: boolean }; error: { hidden: boolean; textContent: string };
    review(): void; allow(): void; cancelConsent(): void; markup(): string; setBlocked(value: boolean): void; changeProvider(): void;
    start(): void; result(r: Result): Promise<void>; cancel(): void; changeKey(key: string): void;
    state(): { key: string; popup: unknown; attempt?: string };
  };
}
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const result = (attempt = 'a'.repeat(32)): Result => ({ type: 'social-publisher:oauth-result', provider: 'linkedin-pages', ok: true, connectionId: 'fixture-page', oauthAttemptId: attempt });
describe('LinkedIn selected Page consent lifecycle', () => {
  it('does not allocate a popup or dispatch before a separate Allow click; Cancel is inert', () => {
    const h = harness(); h.review(); h.review(); expect(h.dialog.open).toBe(true); expect(h.popups).toHaveLength(0); expect(h.requests).toHaveLength(0);
    h.cancelConsent(); h.allow(); expect(h.dialog.open).toBe(false); expect(h.requests).toHaveLength(0);
  });
  it('keeps blocked consent actionable and retries only after another Allow click', () => {
    const h = harness({ blocked: true }); h.review(); h.allow(); expect(h.dialog.open).toBe(true); expect(h.error.hidden).toBe(false); expect(h.state().key).toBe('');
    h.setBlocked(false); h.allow(); expect(h.dialog.open).toBe(false); expect(h.requests).toHaveLength(1);
  });
  it.each(['key', 'provider'])('rejects a changed %s between review and Allow', change => {
    const h = harness(); h.review(); if (change === 'key') h.changeKey('id:fixture-b'); else h.changeProvider(); h.allow();
    expect(h.dialog.open).toBe(false); expect(h.popups).toHaveLength(0); expect(h.requests).toHaveLength(0);
  });
  it('does not request consent when both saved read permissions are already recorded', () => {
    const h = harness({ recorded: true }); h.review(); h.allow(); expect(h.dialog.open).toBe(false); expect(h.popups).toHaveLength(0); expect(h.requests).toHaveLength(0);
    expect(h.markup()).toContain('Page read permissions recorded'); expect(h.markup()).not.toContain('onclick'); expect(h.markup()).toContain('not a live login');
  });
  it('releases the lock when the reserved popup was closed before the delayed start returns', async () => {
    const h = harness(); h.start(); h.popups[0]!.close(); h.requests[0]!.respond(); await flush();
    expect(h.state().key).toBe(''); expect(h.popups[0]!.location.href).toBe(''); expect(h.events).toContain('toast:Connection window was closed. Try connecting again.');
  });

  it('never starts or locks if the popup is blocked or approval declined', () => {
    for (const options of [{ blocked: true }, { approved: false }]) {
      const h = harness(options); h.start(); expect(h.requests).toHaveLength(0); expect(h.state().key).toBe('');
      expect(h.popups.every(popup => popup.closed)).toBe(true);
    }
  });
  it('retains the active existing Page and exact key, and ignores duplicate clicks', async () => {
    const h = harness(); h.start(); h.start(); expect(h.requests).toHaveLength(1); expect(h.popups).toHaveLength(1);
    const u = new URL(h.requests[0]!.url, 'https://synthetic.invalid');
    expect(u.searchParams.get('useCase')).toBe('engagement-review'); expect(u.searchParams.get('replaceConnectionId')).toBe('fixture-page'); expect(h.requests[0]!.key).toBe('id:fixture-a');
    expect(h.state().key).toBe('id:fixture-a'); expect(h.events).not.toContain('load');
    h.requests[0]!.respond(); await flush(); expect(h.popups[0]!.location.href).toBe('https://synthetic.invalid/consent'); expect(h.state().key).toBe('id:fixture-a');
  });
  it.each([true, false])('discards a delayed start response after cancel and a new key/attempt, ok=%s', async ok => {
    const h = harness(); h.start(); h.cancel(); h.changeKey('id:fixture-b'); h.start();
    h.requests[1]!.respond(true, 'b'.repeat(32)); await flush(); const events = [...h.events];
    h.requests[0]!.respond(ok); await flush(); expect(h.events).toEqual(events); expect(h.popups[0]!.closed).toBe(true);
    expect(h.state().key).toBe('id:fixture-b'); expect(h.state().attempt).toBe('b'.repeat(32)); expect(h.popups[1]!.closed).toBe(false);
  });
  it('requires the fresh exact attempt/provider/selected row, not an old active connection', async () => {
    const h = harness(); h.start();
    await h.result(result()); expect(h.state().key).toBe('id:fixture-a');
    h.requests[0]!.respond(); await flush();
    for (const invalid of [result('b'.repeat(32)), { ...result(), oauthAttemptId: undefined }, { ...result(), provider: 'linkedin' }, { ...result(), connectionId: 'other-page' }]) {
      await h.result(invalid); expect(h.state().key).toBe('id:fixture-a'); expect(h.events).not.toContain('load');
    }
    await h.result(result()); await h.result(result()); expect(h.state().key).toBe(''); expect(h.events.filter(e => e === 'load')).toHaveLength(1); expect(h.events).not.toContain('claim');
  });
  it('ignores an old failed callback but ends the current denied attempt', async () => {
    const h = harness(); h.start(); h.requests[0]!.respond(); await flush();
    await h.result({ ...result('b'.repeat(32)), ok: false, message: 'Old denial' }); expect(h.state().key).toBe('id:fixture-a');
    await h.result({ ...result(), ok: false, message: 'Current denial' }); expect(h.state().key).toBe(''); expect(h.events).toContain('toast:Current denial'); expect(h.events).not.toContain('toast:Old denial');
  });
  it('rejects missing attempt identity without navigating to provider', async () => {
    const h = harness(); h.start(); h.requests[0]!.respond(true, null); await flush();
    expect(h.popups[0]!.closed).toBe(true); expect(h.popups[0]!.location.href).toBe(''); expect(h.state().key).toBe('');
  });
});
