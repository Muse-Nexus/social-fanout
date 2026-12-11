import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateTwitterText } from "../src/lib/twitter-text-validation.js";
const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
const draftSource = html.slice(html.indexOf('      const PUBLISH_DRAFT_KEY ='), html.indexOf('      let connectedSet ='));
const xTextSource = html.slice(html.indexOf('      function xTextValidation('), html.indexOf('      async function publishSelectedDestinations('));
function harness(saved?: object, options: {
  key?: string; owner?: string; store?: Map<string,string>; query?: string; current?: () => boolean; confirm?: () => boolean;
} = {}) {
  const owner = options.owner ?? 'owner-a';
  const store = options.store || new Map<string,string>();
  if (saved) store.set(options.key ?? 'sf_publish_draft_v1:' + owner, JSON.stringify(saved));
  const fields = new Map<string, any>();
  for (const id of ['quick-publish-text','quick-publish-media-url','quick-publish-timing','quick-publish-scheduled-at','quick-publish-scheduled-wrap','quick-publish-handoff-note','quick-publish-handoff-copy','quick-publish-restore-legacy','quick-publish-public-alternative','quick-publish-public-copy','quick-x-text-meter']) {
    fields.set(id, Object.assign(new EventTarget(), {value:'', style:{}, hidden:true, textContent:'', querySelector(){return {textContent:''};}, insertAdjacentElement(_where:string, element:any){fields.set(element.id,element);}}));
  }
  const run = new Function('localStorage','document','PLATFORMS','composeHandoff','updateQuickPublishButton','window','dashboardIdentityCurrent','dashboardSessionOwner','dashboardParams', xTextSource + draftSource + 'const installDashboardSessionLifecycle=()=>{};' + html.slice(html.indexOf('      // Install editing listeners synchronously'), html.indexOf('      checkHealth();\n      setInterval(checkHealth, 30000);')) + '; return {readStartHandoff, applyStartHandoff, restoreLegacyPublishingDraft, savePublishingDraft, installPublishingDraftListeners};');
  const api = run({getItem:(key:string)=>store.get(key) || null, setItem:(key:string,value:string)=>store.set(key,value)}, {getElementById:(id:string)=>fields.get(id),createElement:()=>({textContent:'',setAttribute(){},remove(){fields.delete('publishing-storage-warning');}})}, [{id:'instagram'}], null, ()=>{}, {SFXText:{validateTwitterText},confirm:options.confirm}, options.current || (()=>true), owner, new URLSearchParams(options.query));
  return {api, fields, store};
}
describe('Publishing workspace entry', () => {
  it('defaults to Publishing with the real composer before collapsed tools and no Overview page', () => {
    expect(html).toContain('class="section active" id="section-publish"');
    expect(html).not.toContain('id="section-overview"');
    expect(html).not.toContain('data-section="overview"');
    expect(html.indexOf('id="quick-publish-text"')).toBeLessThan(html.indexOf('id="publishing-advanced-tools"'));
    expect(html).toContain('if (section === "overview") section = "publish"');
  });
  it('restores the exact full draft, even with no network picks, without publishing', () => {
    const text = ' 🌊 hello\n'.repeat(130);
    const {api,fields} = harness({version:1,updatedAt:Date.now(),text,mediaUrl:'https://example.com/a.png',timing:'schedule',scheduledAt:'2027-01-10T12:45',networks:[]});
    api.applyStartHandoff();
    expect(fields.get('quick-publish-text').value).toBe(text);
    expect(fields.get('quick-publish-media-url').value).toBe('https://example.com/a.png');
    expect(fields.get('quick-publish-timing').value).toBe('schedule');
    expect(fields.get('quick-publish-scheduled-at').value).toBe('2027-01-10T12:45');
    expect(draftSource).not.toMatch(/quickPublish\(\)|connectPlatform\(/);
  });
  it('persists and restores every media URL in a draft in its original order', () => {
    const first = harness();
    const urls = 'https://media.example.com/cover.jpg\nhttps://media.example.com/details.mov';
    first.fields.get('quick-publish-media-url').value = urls;
    expect(first.api.savePublishingDraft()).toBe(true);
    const reloaded = harness(undefined, { store: first.store });
    reloaded.api.applyStartHandoff();
    expect(reloaded.fields.get('quick-publish-media-url').value).toBe(urls);
  });
  it.each(['sf_start_v1','sf_publish_draft_v1'])('only restores unowned %s by explicit choice and retains its original bytes', key => {
    const text = 'legacy draft '.repeat(60);
    const {api, fields, store} = harness({savedAt:Date.now(),text,networks:[]}, {key});
    const original = store.get(key);
    api.applyStartHandoff();
    expect(fields.get('quick-publish-text').value).toBe('');
    expect(fields.get('quick-publish-restore-legacy').hidden).toBe(false);
    expect(store.has('sf_publish_draft_v1:owner-a')).toBe(false);
    api.restoreLegacyPublishingDraft();
    expect(fields.get('quick-publish-text').value).toBe(text);
    expect(JSON.parse(store.get('sf_publish_draft_v1:owner-a')!)).toMatchObject({version:1,text});
    expect(store.get(key)).toBe(original);
  });
  it('switches between owner drafts and blocks late writes from the old tab', () => {
    let owner = 'owner-a';
    const a = harness(undefined, {current:()=>owner === 'owner-a'});
    a.fields.get('quick-publish-text').value='A private text'; a.api.savePublishingDraft();
    owner='owner-b';
    const b = harness(undefined, {owner,store:a.store});
    b.api.applyStartHandoff();
    expect(b.fields.get('quick-publish-text').value).toBe('');
    b.fields.get('quick-publish-text').value='B private text'; b.api.savePublishingDraft();
    a.fields.get('quick-publish-text').value='stale edit'; expect(a.api.savePublishingDraft()).toBe(false);
    expect([...a.store.keys()].sort()).toEqual(['sf_publish_draft_v1:owner-a','sf_publish_draft_v1:owner-b']);
    for (const [id,text] of [['owner-a','A private text'],['owner-b','B private text']]) {
      const reloaded=harness(undefined,{owner:id,store:a.store});reloaded.api.applyStartHandoff();
      expect(reloaded.fields.get('quick-publish-text').value).toBe(text);
    }
  });
  it('preserves a later tab’s save after a canceled legacy restore or a concurrent edit during confirmation', () => {
    const store=new Map<string,string>();
    const key='sf_publish_draft_v1:owner-a';
    const next=JSON.stringify({version:1,text:'saved while the confirmation is open'});
    let confirmations=0;
    const tab=harness({text:'ambiguous legacy'},{key:'sf_publish_draft_v1',store,confirm:()=>{
      if (++confirmations === 1) return false;
      store.set(key,next);return true;
    }});
    tab.api.applyStartHandoff();
    const first=JSON.stringify({version:1,text:'saved after legacy was offered'});
    store.set(key,first);
    tab.api.restoreLegacyPublishingDraft();
    expect(store.get(key)).toBe(first);
    tab.api.restoreLegacyPublishingDraft();
    expect(confirmations).toBe(2);expect(store.get(key)).toBe(next);
    expect(tab.fields.get('quick-publish-text').value).toBe('');
    expect(tab.fields.get('quick-publish-handoff-copy').textContent).toContain('changed in another tab');
  });
  it('restores a public handoff only on its sign-in return, preserving an existing owner draft', () => {
    const guest = {version:1,updatedAt:1,text:'guest draft',mediaUrl:'https://example.com/guest',timing:'schedule',scheduledAt:'2027-01-02T13:30',networks:['instagram']};
    const store = new Map([['sf_public_publish_draft_v1',JSON.stringify(guest)]]);
    const plain=harness(undefined,{store});plain.api.applyStartHandoff();
    expect(plain.fields.get('quick-publish-text').value).toBe('');
    const returning=harness(undefined,{store,query:'draft=public'});returning.api.applyStartHandoff();
    expect(returning.fields.get('quick-publish-text').value).toBe(guest.text);
    const own = {version:1,updatedAt:1,text:'B own text',networks:[]};
    const b=harness(own,{owner:'owner-b',store,query:'draft=public'});b.api.applyStartHandoff();
    expect(b.fields.get('quick-publish-text').value).toBe(own.text);
    expect(b.fields.get('quick-publish-public-alternative').hidden).toBe(false);
    for (const value of [guest.text,guest.mediaUrl,guest.scheduledAt,...guest.networks]) {
      expect(b.fields.get('quick-publish-public-copy').value).toContain(value);
    }
    expect(store.get('sf_public_publish_draft_v1')).toBe(JSON.stringify(guest));
    expect(store.get('sf_publish_draft_v1:owner-b')).toBe(JSON.stringify(own));
  });
  it('restores a full X draft and refreshes the actual weighted meter without truncation', () => {
    const text = '👨‍👩‍👧‍👦'.repeat(140);
    const {api, fields} = harness({version:1,updatedAt:Date.now(),text,networks:[]});
    api.applyStartHandoff();
    expect(fields.get('quick-publish-text').value).toBe(text);
    expect(fields.get('quick-x-text-meter').textContent).toContain('280 / 280 weighted characters');
  });
  it('preserves edits made while authentication/bootstrap is still resolving', () => {
    const {api,fields} = harness({version:1,updatedAt:Date.now(),text:'old',networks:[]});
    fields.get('quick-publish-text').value='new unsent draft';
    fields.get('quick-publish-text').dispatchEvent(new Event('input'));
    api.applyStartHandoff();
    expect(fields.get('quick-publish-text').value).toBe('new unsent draft');
  });
  it('registers real input/change listeners once before asynchronous startup, without a template operation', () => {
    const {api,fields,store}=harness({version:1,updatedAt:Date.now(),text:'old',networks:[]});
    expect(html.indexOf('      installPublishingDraftListeners();')).toBeLessThan(html.indexOf('      validateDashboardSession()'));
    const templateWriter=html.slice(html.indexOf('      function writePostTemplates('),html.indexOf('      function renderPostTemplates('));
    expect(templateWriter).not.toContain('installPublishingDraftListeners');
    expect(templateWriter).not.toContain('addEventListener');
    let writes=0;
    const originalSet=store.set.bind(store);
    store.set=(key,value)=>{writes++;return originalSet(key,value);};
    api.installPublishingDraftListeners();
    fields.get('quick-publish-text').value='typed before session resolved';
    fields.get('quick-publish-text').dispatchEvent(new Event('input'));
    expect(writes).toBe(1);
    fields.get('quick-publish-timing').value='schedule';
    fields.get('quick-publish-timing').dispatchEvent(new Event('change'));
    expect(writes).toBe(2);
    api.applyStartHandoff();
    expect(fields.get('quick-publish-text').value).toBe('typed before session resolved');
    expect(JSON.parse(store.get('sf_publish_draft_v1:owner-a')!)).toMatchObject({text:'typed before session resolved',timing:'schedule'});
  });
  it.each([NaN,Date.now()+100000,Date.now()-8*86400000])('retains recoverable content regardless of timestamp (%s)', updatedAt => {
    const {api}=harness({version:1,updatedAt,text:'keep my draft',networks:[]});
    expect(api.readStartHandoff()).toMatchObject({text:'keep my draft',networks:[]});
  });
  it('keeps a visible warning when storage fails without clearing editor contents', () => {
    const {api,fields,store}=harness({version:1,updatedAt:Date.now(),text:'saved',networks:[]});
    fields.get('quick-publish-text').value='new unsaved content';
    store.set=()=>{throw new Error('storage full');};
    api.savePublishingDraft();
    expect(fields.get('quick-publish-text').value).toBe('new unsaved content');
    expect(fields.get('publishing-storage-warning').textContent).toContain('could not save');
  });
  it('rejects explicitly unsupported versions rather than rewriting their data', () => {
    const {api}=harness({version:2,updatedAt:Date.now(),text:'future schema',networks:[]});
    expect(api.readStartHandoff()).toBeNull();
  });
});
