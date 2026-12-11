import {initializeOrdinaryOwnedMediaV2} from '../src/lib/ordinary-owned-v2-startup.js';
import type {ApiKeyStore} from '../src/lib/api-key-store.js';
import type {ConnectionsStore} from '../src/lib/connections-store.js';
import {describe,it,expect,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {createOrdinaryOwnedMarkerStore} from '../src/lib/ordinary-owned-marker-store.js';
import {createOrdinaryOwnedMarkerCleanup} from '../src/lib/ordinary-owned-marker-cleanup.js';
const bucket='synthetic-private',now=Date.now();
function setup(overrides:Record<string,unknown>={}){
 const id=randomUUID(),markerId=randomUUID(),item={id,bucket,objectPath:`assets/${id}.png`,policyVersion:'old-approved-policy'};
 const replaceAndObserveMarker=vi.fn(async()=>({protocolVersion:1 as const,outcome:'unknown' as const}));
 const storageForPolicy=vi.fn(()=>({replaceAndObserveMarker}));
 const call=vi.fn(async(action:string,input:Record<string,unknown>={}):Promise<unknown>=>{
  if(action==='due')return {items:[item]};
  if(action==='begin')return {assetId:id,bucket,objectPath:item.objectPath,markerId,mime:'image/png',claim:input.claim,policyVersion:item.policyVersion,expiresAt:now+120000,...overrides};
  if(action==='finish')return {state:'pending'};
  throw Error('Unexpected RPC');
 });
 const worker=createOrdinaryOwnedMarkerCleanup({enabled:true,store:{durable:true,call},bucket,now:()=>now,storageForPolicy});
 return {worker,call,storageForPolicy,replaceAndObserveMarker,item};
}
describe('marker cleanup bounded orchestration',()=>{
 it('uses immutable asset policy, retains unknown proof, never calls delete/sign/publish',async()=>{const f=setup();await f.worker.runOnce();expect(f.storageForPolicy).toHaveBeenCalledExactlyOnceWith('old-approved-policy');expect(f.call.mock.calls.map(x=>x[0])).toEqual(['due','begin','finish']);expect(f.call.mock.calls[2][1]).toMatchObject({assetId:f.item.id,evidence:{outcome:'unknown'}});});
 it('does not touch Storage while authoritative SQL defers admitted consumer horizon',async()=>{const f=setup();f.call.mockImplementation(async action=>action==='due'?{items:[f.item]}:null);await f.worker.runOnce();expect(f.replaceAndObserveMarker).not.toHaveBeenCalled();expect(f.call.mock.calls.map(x=>x[0])).toEqual(['due','begin']);});
 it.each([{bucket:'foreign'},{policyVersion:'different'},{markerId:'bad'},{mime:'text/html'},{objectPath:'foreign/path'},{expiresAt:now-1},{expiresAt:now+120001},{claim:'bad'}])('does not issue marker for unbound claim %j',async patch=>{const f=setup(patch);await f.worker.runOnce();expect(f.replaceAndObserveMarker).not.toHaveBeenCalled();expect(f.call.mock.calls.some(x=>x[0]==='finish')).toBe(false);});
 it('coalesces overlapping ticks and resumes after failed scan',async()=>{let reject!:(e:Error)=>void;const call=vi.fn(async()=>new Promise((_,r)=>{reject=r;}));const storageForPolicy=vi.fn();const worker=createOrdinaryOwnedMarkerCleanup({enabled:true,store:{durable:true,call},bucket,storageForPolicy});const pending=worker.runOnce();await Promise.resolve();await worker.runOnce();expect(call).toHaveBeenCalledTimes(1);reject(Error('unavailable'));await expect(pending).rejects.toThrow();call.mockResolvedValueOnce({items:[]});await worker.runOnce();expect(call).toHaveBeenCalledTimes(2);});
 it('limits work to five claims per twenty-row page',async()=>{const f=setup();f.call.mockImplementation(async action=>action==='due'?{items:Array.from({length:20},()=>f.item)}:null);await f.worker.runOnce();expect(f.call.mock.calls.filter(x=>x[0]==='begin')).toHaveLength(5);});
 it('is zero IO when unsupported/off',async()=>{const call=vi.fn(),storageForPolicy=vi.fn();await createOrdinaryOwnedMarkerCleanup({store:{durable:true,call},bucket,storageForPolicy}).runOnce();expect(call).not.toHaveBeenCalled();expect(storageForPolicy).not.toHaveBeenCalled();});
 it('does not retry an uncertain marker operation in the same tick',async()=>{const f=setup();f.replaceAndObserveMarker.mockRejectedValueOnce(Error('lost'));await f.worker.runOnce();expect(f.replaceAndObserveMarker).toHaveBeenCalledTimes(1);expect(f.call.mock.calls.map(x=>x[0])).toEqual(['due','begin']);});
});
describe('fixed marker RPC transport',()=>{
 it('uses only fixed endpoint, bounded typed body and no redirects',async()=>{const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({items:[]}));const store=createOrdinaryOwnedMarkerStore({url:'https://fixture.invalid',serviceRoleKey:'synthetic',fetchImpl});await store.call('due');expect(fetchImpl.mock.calls[0][0]).toBe('https://fixture.invalid/rest/v1/rpc/ordinary_owned_marker_v1');expect(fetchImpl.mock.calls[0][1]?.redirect).toBe('error');expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({p_input:{action:'due'}});await expect(store.call('sql')).rejects.toThrow('owned_marker_action');await expect(store.call('due',{action:'finish'})).rejects.toThrow('owned_marker_action');expect(fetchImpl).toHaveBeenCalledTimes(1);});
 it('does not retry or expose raw server errors',async()=>{const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({message:'synthetic-private-provider-detail'},{status:400}));const store=createOrdinaryOwnedMarkerStore({url:'https://fixture.invalid',serviceRoleKey:'synthetic',fetchImpl});await expect(store.call('finish')).rejects.toThrow('owned_marker_store_unavailable');expect(fetchImpl).toHaveBeenCalledTimes(1);});
 it('rejects oversized metadata and request before additional network IO',async()=>{const fetchImpl=vi.fn<typeof fetch>(async()=>new Response('x'.repeat(65537)));const store=createOrdinaryOwnedMarkerStore({url:'https://fixture.invalid',serviceRoleKey:'synthetic',fetchImpl});await expect(store.call('readiness')).rejects.toThrow('owned_marker_store_unavailable');await expect(store.call('begin',{policyVersion:'x'.repeat(16385)})).rejects.toThrow('owned_marker_store_unavailable');expect(fetchImpl).toHaveBeenCalledTimes(1);});
});

describe('marker startup compatibility',()=>{
 const setup=(mode:string,markerCleanupSupported?:boolean)=>{
  const fetchImpl=vi.fn<typeof fetch>(async(url,init)=>{const action=JSON.parse(String(init?.body)).p_input.action;if(String(url).endsWith('/ordinary_owned_media_v2')&&action==='readiness')return Response.json({schemaVersion:2,available:false,bucket:null,policyVersion:null,readLifetimeSeconds:null,...(markerCleanupSupported===undefined?{}:{markerCleanupSupported})});if(action==='cleanup_due'||action==='due')return Response.json({items:[]});throw Error('Unexpected external call');});
  const installOwnedUsageAccounting=vi.fn();
  return {fetchImpl,installOwnedUsageAccounting,options:{mode,url:'https://fixture.invalid',serviceRoleKey:'synthetic',bucket,policyVersion:'current-policy',readLifetimeSeconds:300,graphApiVersion:'v23.0',fetchImpl,apiKeyStore:{installOwnedUsageAccounting} as unknown as ApiKeyStore,connectionsStore:{} as ConnectionsStore}};
 };
 it('OFF is zero database/storage/accounting IO',async()=>{const f=setup('off',true);expect(await initializeOrdinaryOwnedMediaV2(f.options)).toEqual({});expect(f.fetchImpl).not.toHaveBeenCalled();expect(f.installOwnedUsageAccounting).not.toHaveBeenCalled();});
 it('old schema retains cleanup but never calls marker RPC',async()=>{const f=setup('hold');const runtime=await initializeOrdinaryOwnedMediaV2(f.options);await runtime.cleanup!.runOnce();expect(f.fetchImpl.mock.calls.map(([url])=>String(url))).toEqual(['https://fixture.invalid/rest/v1/rpc/ordinary_owned_media_v2','https://fixture.invalid/rest/v1/rpc/ordinary_owned_media_v2']);expect(runtime.feature).toBeUndefined();});
 it('HOLD and absent global policy still scan marker obligations once schema supports them',async()=>{const f=setup('hold',true);const runtime=await initializeOrdinaryOwnedMediaV2(f.options);await runtime.cleanup!.runOnce();expect(f.fetchImpl.mock.calls.map(([url])=>String(url))).toEqual(['https://fixture.invalid/rest/v1/rpc/ordinary_owned_media_v2','https://fixture.invalid/rest/v1/rpc/ordinary_owned_media_v2','https://fixture.invalid/rest/v1/rpc/ordinary_owned_marker_v1']);expect(runtime.feature).toBeUndefined();expect(f.installOwnedUsageAccounting).toHaveBeenCalledTimes(1);});
});
