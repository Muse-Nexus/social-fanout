import {resolveThreadsAccessToken} from './threads.js';
import type {ConnectionsStore} from '../lib/connections-store.js';
import type {Provider} from './types.js';
import type {OrdinaryOwnedActor} from '../lib/ordinary-owned-store.js';
import type {OwnedTarget,OwnedResolvedTarget,OwnedV2Resolver} from '../lib/ordinary-owned-v2-types.js';
import {OWNED_CAPABILITIES} from '../lib/ordinary-owned-v2-types.js';
/** Captured existing native resolvers, scoped before reading credentials. Never infer an author from a handle. */
export function createOwnedTargetResolver(connections:ConnectionsStore,providers:Provider[],options:{fetchImpl?:typeof fetch}={}):OwnedV2Resolver{
 async function rows(who:OrdinaryOwnedActor){
  if(!connections.listManyWithCredentials)throw Error('owned_inventory_unavailable');
  const found=(await connections.listManyWithCredentials([who.keyFingerprint])).filter(c=>c.apiKeyId===who.keyFingerprint&&c.status==='active'&&OWNED_CAPABILITIES.some(p=>p.provider===c.provider));if(found.length>100)throw Error('owned_inventory_limit');return found;
 }
 async function targets(c:Awaited<ReturnType<typeof rows>>[number]){
  const provider=providers.find(p=>p.descriptor.id===c.provider);if(!provider?.publishStrictPost)return [];
  const snapshot=structuredClone(c.credentials);
  const found=provider.listStrictPublishTargets?await provider.listStrictPublishTargets(snapshot,c.id):[provider.resolveStrictPublishTarget?.(snapshot)].filter(x=>!!x);
  return found.map(t=>({provider:c.provider,platform:t!.platform,connectionId:c.id,targetKind:t!.kind,targetId:t!.id,label:t!.label??c.brandLabel??c.handle,expectedCredentials:snapshot}));
 }
 async function bounded<T,R>(items:T[],fn:(item:T)=>Promise<R>):Promise<R[]>{const deadline=Date.now()+15000,result:R[]=new Array(items.length);let index=0;await Promise.all(Array.from({length:Math.min(3,items.length)},async()=>{for(;;){const i=index++;if(i>=items.length)return;if(Date.now()>=deadline)throw Error('owned_target_deadline');const value=await fn(items[i]);if(Date.now()>=deadline)throw Error('owned_target_deadline');result[i]=value;}}));return result;}
 return {async inventory(who){const groups=await bounded(await rows(who),async c=>{try{return await targets(c);}catch{return [];}});return groups.flat().map(({expectedCredentials:_,...safe})=>safe);},
 async resolve(who,wanted){if(wanted.length<1||wanted.length>12)throw Error('owned_target_limit');const all=await rows(who);return bounded(wanted,async target=>{let c=all.find(c=>c.id===target.connectionId&&c.provider===target.provider);if(!c)throw Error('owned_target_unavailable');if(c.provider==='threads'){if(!await resolveThreadsAccessToken(c.credentials,c.id,{connectionsStore:connections,fetchImpl:options.fetchImpl}))throw Error('owned_target_refresh_unavailable');c=(await rows(who)).find(row=>row.id===target.connectionId&&row.provider===target.provider);if(!c)throw Error('owned_target_unavailable');}const exact=(await targets(c)).filter(t=>t.platform===target.platform&&t.targetKind===target.targetKind&&t.targetId===target.targetId);if(exact.length!==1)throw Error('owned_target_unavailable');const {targetId,...selected}=target;return {...selected,nativeTargetId:targetId,expectedCredentials:exact[0].expectedCredentials};});}};
}
