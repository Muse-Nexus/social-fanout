import {readFileSync} from 'node:fs';
import {describe,it,expect,vi} from 'vitest';
import {createLinkedInProvider} from '../src/providers/linkedin.js';
import {createMemoryConnectionsStore} from '../src/lib/connections-store.js';
import {linkedInReviewScopes,validLinkedInReviewBinding} from '../src/lib/linkedin-review-scope.js';
const binding={connectionId:'00000000-0000-0000-0000-000000000001',ownerUserId:'00000000-0000-0000-0000-000000000002',apiKeyRecordId:'key_a',organizationId:'123',connectionVersion:'2026-11-01T00:00:00.000001Z',existingScopes:['rw_organization_admin','w_organization_social']};
function setup(scope:string|undefined=linkedInReviewScopes(binding).join(' ')) {
 const store=createMemoryConnectionsStore();
 store.completeLinkedInReview=vi.fn(async()=>({id:binding.connectionId,apiKeyId:'fp',provider:'linkedin-pages',handle:'Owned Page',status:'active' as const,createdAt:'2026-01-01',updatedAt:'2026-11-01'}));
 const create=vi.spyOn(store,'create'); const urls:string[]=[];
 const fetchImpl=vi.fn(async(input:unknown)=>{const url=String(input);urls.push(url);
  if(url.includes('/accessToken'))return new Response(JSON.stringify({access_token:'synthetic_only',scope,expires_in:100}));
  if(url.includes('organizationAcls'))return new Response(JSON.stringify({elements:[{organization:'urn:li:organization:123',role:'ADMINISTRATOR'},{organization:'urn:li:organization:999',role:'ADMINISTRATOR'}]}));
  if(url.includes('/organizations/123'))return new Response(JSON.stringify({id:123,localizedName:'Owned Page'}));
  throw new Error('Unexpected endpoint');
 }) as unknown as typeof fetch;
 const provider=createLinkedInProvider({id:'linkedin-pages',clientId:'fake',clientSecret:'fake',redirectUri:'https://example.com/callback',scopes:binding.existingScopes,connectionsStore:store,fetchImpl});
 return {store,create,urls,provider};
}
describe('owner-bound LinkedIn Page read reconnect',()=>{
 it('leaves ordinary OAuth unchanged and adds only two reads for explicit purpose',async()=>{
  const {provider}=setup();
  const normal=await provider.startOAuth({apiKeyFingerprint:'fp'});
  expect(new URL(normal.authorizationUrl).searchParams.get('scope')).toBe(binding.existingScopes.join(' '));
  const review=await provider.startOAuth({apiKeyFingerprint:'fp',linkedInReview:binding,useCase:'engagement-review'});
  expect(new URL(review.authorizationUrl).searchParams.get('scope')).toBe(linkedInReviewScopes(binding).join(' '));
 });
 it('saves only selected Page through atomic store, never member/other Page',async()=>{
  const {provider,store,create,urls}=setup();
  const result=await provider.handleOAuthCallback({code:'fake',state:'private-state',apiKeyFingerprint:'fp',linkedInReview:binding});
  expect(result.connection?.id).toBe(binding.connectionId);expect(create).not.toHaveBeenCalled();
  expect(store.completeLinkedInReview).toHaveBeenCalledTimes(1);
  expect(urls.some(u=>u.includes('999')||u.includes('userinfo'))).toBe(false);
  expect(JSON.stringify(result)).not.toContain('synthetic_only');
 });
 for(const scope of ['', 'w_organization_social', linkedInReviewScopes(binding).join(' ')+' email'])it(`rejects missing or extra token scopes: ${scope}`,async()=>{
  const {provider,store}=setup(scope);
  await expect(provider.handleOAuthCallback({code:'fake',state:'private-state',apiKeyFingerprint:'fp',linkedInReview:binding})).rejects.toThrow('exactly');
  expect(store.completeLinkedInReview).not.toHaveBeenCalled();
 });
 it('rejects stale final owner/version result',async()=>{
  const {provider,store}=setup();vi.mocked(store.completeLinkedInReview!).mockResolvedValue(undefined);
  await expect(provider.handleOAuthCallback({code:'fake',state:'private-state',apiKeyFingerprint:'fp',linkedInReview:binding})).rejects.toThrow('owner changed');
 });
 it('rejects malformed binding and unknown captured scope',()=>{
  expect(validLinkedInReviewBinding({...binding,existingScopes:[...binding.existingScopes,'email']})).toBe(false);
  expect(validLinkedInReviewBinding({...binding,organizationId:'not-org'})).toBe(false);
 });
});

it('UI starts only after a separate in-page Allow choice and tracks the same popup attempt',()=>{
 const html=readFileSync(new URL('../src/dashboard/ui.html',import.meta.url),'utf8');
 const chunk=html.slice(html.indexOf('      function linkedinReviewButton'),html.indexOf('      function linkedinReconnectButton'));
 const harness=new Function(`let activeKey='key_a',selectedKeyRevision=1,accountInventoryLoading=false,pendingOAuthKey=null,publishingKeySwitchPending=false,publishingKeyCreationPending=false,pendingLinkedInReview=null,pendingLinkedInReviewConsent=null;
 const dashboardConnections=[{id:'owned',platform:'linkedin-pages'}];const calls=[],events=[];
 const dialog={open:false,showModal(){this.open=true},close(){this.open=false}},element={hidden:true,textContent:''};
 const document={getElementById:id=>id==='linkedin-review-consent'?dialog:element};
 const toast=()=>{},confirm=()=>{throw Error('Native confirm must not run')},window={open:()=>{events.push('open');return {close:()=>events.push('close')}}},lockPublishingKeyForOAuth=()=>{pendingOAuthKey=activeKey},dashboardReturnToPath=()=>'/dashboard';
 const openOAuthPopup=(...args)=>calls.push(args);
 ${chunk}
 return {run:reconnectLinkedInReview,cancel:cancelLinkedInReviewConsent,allow:allowLinkedInReviewConsent,calls,events,pending:()=>pendingLinkedInReview};`)();
 harness.run('owned');expect(harness.calls).toHaveLength(0);expect(harness.events).toEqual([]);
 harness.cancel();harness.allow();expect(harness.calls).toHaveLength(0);expect(harness.events).toEqual([]);
 harness.run('foreign');expect(harness.calls).toHaveLength(0);
 harness.run('owned');harness.allow();expect(harness.calls).toHaveLength(1);expect(harness.events).toEqual(['open']);
 expect(harness.calls[0][2]).toMatchObject({useCase:'engagement-review',replaceConnectionId:'owned',keyAlreadyLocked:true});
 expect(harness.pending()).toMatchObject({connectionId:'owned',provider:'linkedin-pages'});
});
