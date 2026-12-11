// Synthetic, keyless source checks. No provider, database or secret access.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createThreadsProvider, resolveThreadsAccessToken} from '../src/providers/threads.ts';
import {createSupabaseConnectionsStore} from '../src/lib/supabase-connections-store.ts';
import {createOwnedTargetResolver} from '../src/providers/ordinary-owned-targets.ts';
const json=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
const original={accessToken:'synthetic-old',expiresAt:Date.now()+1000,userId:'123',user:{id:'123',username:'example'},customOption:{retain:true}};
const captured=()=>({state:'captured',actor:{ownerId:'owner',keyId:'key',keyFingerprint:'fingerprint'},connectionId:'connection',provider:'threads',expectedCredentials:structuredClone(original),expectedOwnerSecurityGeneration:11,expectedKeySecurityGeneration:5,expectedSecurityGeneration:7,expectedCredentialRevision:3});
const proof=()=>({data:{is_valid:true,user_id:'123',app_id:'app',scopes:['threads_content_publish','threads_basic']}});
let checks=0;
async function test(name,fn){await fn();checks++;console.log('PASS',name);}
function runtime({after=proof(),before=proof(),commit=true,capture=captured()}={}){
 const calls=[],writes=[];let count=0;
 const store={captureCredentialRefresh:async()=>capture,commitCredentialRefresh:async(c,p)=>{writes.push(['verified',c,p]);return commit;},compareAndUpdateCredentials:async(...args)=>{writes.push(['fenced',...args]);return true;},updateCredentials:async(...args)=>{writes.push(['legacy',...args]);}};
 const fetchImpl=async(url,init)=>{calls.push({url,init});if(String(url).includes('debug_token'))return json(count++===0?before:after);return json({access_token:'synthetic-new',expires_in:5184000});};
 return {calls,writes,store,connectionsStore:store,fetchImpl};
}
await test('provider-verified same grant commits token-only patch and preserves options',async()=>{
 const r=runtime();assert.equal(await resolveThreadsAccessToken(original,'connection',r),'synthetic-new');assert.equal(r.calls.length,3);assert.deepEqual(r.writes.map(x=>x[0]),['verified']);assert.deepEqual(Object.keys(r.writes[0][2]).sort(),['accessToken','expiresAt','expiresIn','refreshedAt']);assert.deepEqual(r.writes[0][1].expectedCredentials.customOption,{retain:true});assert.equal(r.calls[0].init.signal,r.calls[2].init.signal);
});
for(const [name,alter] of [['changed account',p=>p.data.user_id='456'],['reduced scope',p=>p.data.scopes=['threads_basic']],['extra scope',p=>p.data.scopes.push('threads_read_replies')],['changed app',p=>p.data.app_id='other'],['revoked provider grant',p=>p.data.is_valid=false],['unknown scopes',p=>delete p.data.scopes]])await test(name+' cannot use verified exception',async()=>{const after=proof();alter(after);const r=runtime({after});await resolveThreadsAccessToken(original,'connection',r);assert.deepEqual(r.writes.map(x=>x[0]),['fenced']);assert.deepEqual(r.writes[0][2],original);assert.deepEqual(r.writes[0][4],{apiKeyId:'fingerprint',provider:'threads'});});
await test('stale CAS cannot fall back or use rotated token',async()=>{const r=runtime({commit:false});await assert.rejects(()=>resolveThreadsAccessToken(original,'connection',r),/credential_refresh_unavailable/);assert.deepEqual(r.writes.map(x=>x[0]),['verified']);});
await test('non-owned and hook-free existing refresh remains unchanged',async()=>{for(const noHook of [false,true]){const r=runtime({capture:undefined});r.store.captureCredentialRefresh=async()=>undefined;if(noHook)delete r.store.captureCredentialRefresh;assert.equal(await resolveThreadsAccessToken(original,'connection',r),'synthetic-new');assert.equal(r.calls.length,1);assert.equal(r.writes[0][0],'legacy');}});
await test('fresh token needs no capture or provider request',async()=>{const r=runtime();assert.equal(await resolveThreadsAccessToken({...original,expiresAt:Date.now()+30*86400000},'connection',r),'synthetic-old');assert.equal(r.calls.length,0);assert.equal(r.writes.length,0);});
await test('actual Supabase hooks pin capture and reject forged/replayed values',async()=>{
 const rpc=[];const store=createSupabaseConnectionsStore({url:'https://synthetic.invalid',serviceRoleKey:'synthetic-only',fetchImpl:async()=>json([{id:'connection',api_key_id:'fingerprint',provider:'threads',credentials:original}])});
 assert.equal(await store.captureCredentialRefresh('connection',original),undefined);
 store.installOwnedCredentialRefresh({call:async(action,input)=>{rpc.push({action,input});return action==='refresh_capture'?captured():{changed:true};}});
 const capture=await store.captureCredentialRefresh('connection',original);assert.ok(capture);assert.equal(await store.commitCredentialRefresh({...capture},{accessToken:'synthetic-new'}),false);
 capture.actor.ownerId='forged';assert.equal(await store.commitCredentialRefresh(capture,{accessToken:'synthetic-new'}),true);assert.equal(rpc.at(-1).input.actor.ownerId,'owner');assert.equal(await store.commitCredentialRefresh(capture,{accessToken:'again'}),false);
 await assert.rejects(()=>store.captureCredentialRefresh('connection',{...original,accessToken:'stale'}),/credential_refresh_stale/);
});
await test('ordinary authorized resolver refreshes before capturing admission; inventory is read-only',async()=>{
 const r=runtime();let credentials=structuredClone(original);r.store.commitCredentialRefresh=async(c,p)=>{credentials={...credentials,...p};r.writes.push(['verified']);return true;};r.store.listManyWithCredentials=async()=>[{id:'connection',apiKeyId:'fingerprint',provider:'threads',status:'active',handle:'example',credentials}];
 const providers=[{descriptor:{id:'threads'},publishStrictPost(){throw Error('native call forbidden');},resolveStrictPublishTarget:c=>({platform:'threads',kind:'account',id:c.userId})}];const resolver=createOwnedTargetResolver(r.store,providers,{fetchImpl:r.fetchImpl});const actor=captured().actor;
 const inventory=await resolver.inventory(actor);assert.equal(r.calls.length,0);const resolved=await resolver.resolve(actor,inventory);assert.equal(resolved[0].expectedCredentials.accessToken,'synthetic-new');assert.deepEqual(resolved[0].expectedCredentials.customOption,{retain:true});assert.equal(r.calls.length,3);
});
for (const fault of ['capture rejected','verified CAS false','verified CAS throws','unverified CAS false','unverified CAS throws']) await test(fault+' blocks actual normal publish without stale-token send',async()=>{
 const r=runtime({after:fault.startsWith('unverified')?{data:{}}:proof()});
 if(fault==='capture rejected')r.store.captureCredentialRefresh=async()=>{throw Error('owned unavailable');};
 if(fault.startsWith('verified CAS'))r.store.commitCredentialRefresh=async()=>{if(fault.endsWith('throws'))throw Error('CAS failed');return false;};
 if(fault.startsWith('unverified CAS'))r.store.compareAndUpdateCredentials=async()=>{if(fault.endsWith('throws'))throw Error('CAS failed');return false;};
 const provider=createThreadsProvider({...r,resolveCredentials:async()=>original});
 await assert.rejects(()=>provider.publishPost({platform:'threads',connectionId:'connection',text:'Synthetic only'}),/credential_refresh_unavailable/);
 assert.equal(r.writes.length,0);assert.equal(r.calls.filter(c=>/\/(?:\d+|me)\/threads/.test(c.url)).length,0);
});
await test('resolver rejects failed owned refresh before admission snapshot',async()=>{
 const r=runtime({commit:false});r.store.listManyWithCredentials=async()=>[{id:'connection',apiKeyId:'fingerprint',provider:'threads',status:'active',credentials:original}];
 const resolver=createOwnedTargetResolver(r.store,[{descriptor:{id:'threads'},publishStrictPost(){},resolveStrictPublishTarget:()=>({platform:'threads',kind:'account',id:'123'})}],{fetchImpl:r.fetchImpl});
 await assert.rejects(()=>resolver.resolve(captured().actor,[{connectionId:'connection',provider:'threads',platform:'threads',targetKind:'account',targetId:'123'}]),/credential_refresh_unavailable/);
});
for(const state of [null,{state:'unavailable'},{state:'not_owned'}])await test('Supabase capture classifies '+JSON.stringify(state),async()=>{
 const store=createSupabaseConnectionsStore({url:'https://synthetic.invalid',serviceRoleKey:'synthetic-only',fetchImpl:async()=>json([{id:'connection',api_key_id:'fingerprint',provider:'threads',credentials:original}])});
 store.installOwnedCredentialRefresh({call:async()=>state});
 if(state?.state==='not_owned')assert.equal(await store.captureCredentialRefresh('connection',original),undefined);
 else await assert.rejects(()=>store.captureCredentialRefresh('connection',original),/credential_refresh_stale/);
});
for(const kind of ['oversize','invalid UTF8','HTTP rejection'])await test('owned exchange rejects '+kind+' with no persistence or native call',async()=>{
 const r=runtime();const originalFetch=r.fetchImpl;r.fetchImpl=async(url,init)=>{if(String(url).includes('refresh_access_token'))return kind==='oversize'?new Response('x'.repeat(16385)):kind==='invalid UTF8'?new Response(new Uint8Array([0xff,0xff])):new Response('{}',{status:401});return originalFetch(url,init);};
 const provider=createThreadsProvider({...r,resolveCredentials:async()=>original});await assert.rejects(()=>provider.publishPost({platform:'threads',connectionId:'connection',text:'Synthetic only'}),/credential_refresh_unavailable/);assert.equal(r.writes.length,0);
});
for(const field of ['expectedOwnerSecurityGeneration','expectedKeySecurityGeneration'])for(const value of [undefined,null,'1',0,-1,1.5,NaN,Number.MAX_SAFE_INTEGER+1])await test('capture rejects invalid '+field+' '+String(value),async()=>{
 const store=createSupabaseConnectionsStore({url:'https://synthetic.invalid',serviceRoleKey:'synthetic-only',fetchImpl:async()=>json([{id:'connection',api_key_id:'fingerprint',provider:'threads',credentials:original}])});
 store.installOwnedCredentialRefresh({call:async()=>({...captured(),[field]:value})});
 await assert.rejects(()=>store.captureCredentialRefresh('connection',original),/credential_refresh_stale/);
});
for(const field of ['expectedOwnerSecurityGeneration','expectedKeySecurityGeneration'])await test(field+' is pinned and stale ABA cannot commit',async()=>{
 let current=structuredClone(captured());let submitted;
 const store=createSupabaseConnectionsStore({url:'https://synthetic.invalid',serviceRoleKey:'synthetic-only',fetchImpl:async()=>json([{id:'connection',api_key_id:'fingerprint',provider:'threads',credentials:original}])});
 store.installOwnedCredentialRefresh({call:async(action,input)=>{if(action==='refresh_capture')return structuredClone(current);submitted=input;return {changed:input.expectedOwnerSecurityGeneration===current.expectedOwnerSecurityGeneration&&input.expectedKeySecurityGeneration===current.expectedKeySecurityGeneration};}});
 const capture=await store.captureCredentialRefresh('connection',original);const before=capture[field];current[field]++;capture[field]=current[field]; // simulate attempted alteration after an owner/key ABA
 assert.equal(await store.commitCredentialRefresh(capture,{accessToken:'synthetic-new'}),false);assert.equal(submitted[field],before);assert.equal(submitted.expectedOwnerSecurityGeneration,11);assert.equal(submitted.expectedKeySecurityGeneration,5);
});
await test('source keeps verification out of one-use native send',async()=>{const send=readFileSync(new URL('../src/providers/ordinary-owned-v2-send.ts',import.meta.url),'utf8');assert.doesNotMatch(send,/resolveThreadsAccessToken|commitCredentialRefresh|refresh_access_token/);const store=readFileSync(new URL('../src/lib/supabase-connections-store.ts',import.meta.url),'utf8');assert.match(store,/expectedCredentialRevision/);assert.match(store,/captures\.delete\(capture\)/);});
console.log(`${checks} source checks passed; native acceptance and PostgreSQL trigger execution not run.`);
