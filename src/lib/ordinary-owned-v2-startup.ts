import {createOrdinaryOwnedFirstCommentWorker} from './ordinary-owned-first-comment.js';
import {createFacebookFirstCommentSender} from '../providers/facebook-first-comment.js';
import {createOrdinaryOwnedMarkerStore} from './ordinary-owned-marker-store.js';
import {createOrdinaryOwnedMarkerStorage} from './ordinary-owned-marker-storage.js';
import {createOrdinaryOwnedMarkerCleanup} from './ordinary-owned-marker-cleanup.js';
import {createOrdinaryOwnedV2Store as createOrdinaryOwnedStore} from './ordinary-owned-v2-store.js';
import {createOrdinaryOwnedV2Feature,type OrdinaryOwnedV2Feature} from './ordinary-owned-v2-feature.js';
import {createOwnedV2Content} from './ordinary-owned-v2-storage.js';
import {createOwnedTargetResolver} from '../providers/ordinary-owned-targets.js';
import {createOwnedV2Sender} from '../providers/ordinary-owned-v2-send.js';
import type {ConnectionsStore} from './connections-store.js';
import type {ApiKeyStore} from './api-key-store.js';
import {createMetaProvider} from '../providers/meta.js';
import {createInstagramProvider} from '../providers/instagram.js';
import {createThreadsProvider} from '../providers/threads.js';
import {createLinkedInProvider} from '../providers/linkedin.js';
import {createBlueskyProvider} from '../providers/bluesky.js';
import {createSupabaseMediaUploadStorage} from './supabase-media-upload-storage.js';
import {createSupabaseMediaReadStorage} from './supabase-media-read-storage.js';
import {createOrdinaryOwnedCleanupStorage} from './ordinary-owned-cleanup-storage.js';
import {randomUUID} from 'node:crypto';
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
/** OFF is zero I/O. ACTIVE requires an explicitly reviewed current-deployment
 * policy; HOLD prevents new work but retains cleanup obligations. No restore
 * witness, migrations, grants, bucket creation or operator enrollment here. */
export async function initializeOrdinaryOwnedMediaV2(options:{connectionsStore:ConnectionsStore;apiKeyStore:ApiKeyStore;mode?:string;firstCommentMode?:string;url?:string;serviceRoleKey?:string;bucket?:string;policyVersion?:string;readLifetimeSeconds?:number;graphApiVersion:string;guardedEnabled?:boolean;fetchImpl?:typeof fetch}):Promise<{feature?:OrdinaryOwnedV2Feature;cleanup?:{runOnce():Promise<void>}}>{
 if(options.mode===undefined||options.mode==='off')return {};
 if(!['active','hold'].includes(options.mode)||!options.url||!options.serviceRoleKey||!options.bucket||!options.policyVersion||!Number.isSafeInteger(options.readLifetimeSeconds)||options.readLifetimeSeconds!<120||options.readLifetimeSeconds!>86400)throw Error('ordinary_owned_configuration_unavailable');
 const common={url:options.url,serviceRoleKey:options.serviceRoleKey,fetchImpl:options.fetchImpl};
 const projectRef=/^([a-z0-9]{20})\.supabase\.co$/u.exec(new URL(options.url).hostname)?.[1];
 const store=createOrdinaryOwnedStore(common),configured={bucket:options.bucket,readLifetimeSeconds:options.readLifetimeSeconds,policyVersion:options.policyVersion};
 const readiness=await store.call('readiness',configured);
 if(!record(readiness)||readiness.schemaVersion!==2)throw Error('ordinary_owned_readiness_unavailable');
 if(!options.apiKeyStore.installOwnedUsageAccounting)throw Error('owned_atomic_accounting_unavailable');
 options.apiKeyStore.installOwnedUsageAccounting(store);
 const storage=createOrdinaryOwnedCleanupStorage({...common,bucket:options.bucket,policyVersion:options.policyVersion});let running=false;
 const markerCleanup=readiness.markerCleanupSupported===true?createOrdinaryOwnedMarkerCleanup({enabled:true,store:createOrdinaryOwnedMarkerStore(common),bucket:options.bucket,projectRef,storageForPolicy:policyVersion=>createOrdinaryOwnedMarkerStorage({...common,bucket:options.bucket!,policyVersion})}):undefined;
 const cleanup={async runOnce(){if(running)return;running=true;try{
  const page=await store.call('cleanup_due');if(!record(page)||!Array.isArray(page.items)||page.items.length>100)throw Error('ordinary_owned_cleanup_invalid');
  for(const item of page.items){if(!record(item)||typeof item.id!=='string'||item.bucket!==options.bucket)continue;const claim=randomUUID();
   try{const admitted=await store.call('cleanup_begin',{assetId:item.id,claim,projectRef,policyVersion:options.policyVersion});if(!record(admitted)||typeof admitted.assetId!=='string'||admitted.assetId!==item.id||admitted.bucket!==options.bucket||typeof admitted.objectPath!=='string'||!Number.isSafeInteger(admitted.expiresAt))continue;
    const evidence=await storage.removeAndObserveAbsent({id:admitted.assetId,bucket:options.bucket!,objectPath:admitted.objectPath,cleanupClaim:claim,expiresAt:Number(admitted.expiresAt),versioningEvidence:admitted.versioningEvidence});
    await store.call('cleanup_finish',{assetId:item.id,claim,evidence});
   }catch{/* Durable cleanup obligation stays pending; next tick reconciles, never sends. */}
  }
  await markerCleanup?.runOnce();
 }finally{running=false;}}};
 if(options.mode==='hold'||options.guardedEnabled||readiness.available!==true||readiness.bucket!==options.bucket||readiness.readLifetimeSeconds!==options.readLifetimeSeconds||readiness.policyVersion!==options.policyVersion)return {cleanup};
 options.connectionsStore.installOwnedCredentialRefresh?.(store);
 const uploads=createSupabaseMediaUploadStorage({...common,bucket:options.bucket,enabled:true,requireBoundTokenClaims:true});
 const reads=createSupabaseMediaReadStorage({...common,bucket:options.bucket,enabled:true,readLifetimeSeconds:options.readLifetimeSeconds!});
 const bounded:typeof fetch=async(input,init)=>{const url=new URL(String(input));if(url.protocol!=='https:'||url.username||url.password||!['graph.facebook.com','graph.instagram.com','graph.threads.net','api.linkedin.com','bsky.social'].includes(url.hostname))throw Error('owned_target_origin');const signal=AbortSignal.timeout(10000);const r=await(options.fetchImpl??fetch)(input,{...init,redirect:'error',signal:init?.signal?AbortSignal.any([signal,init.signal]):signal});const reader=r.body?.getReader(),parts:Uint8Array[]=[];let length=0;try{if(reader)for(;;){const part=await reader.read();if(part.done)break;length+=part.value.length;if(length>65536)throw Error('owned_target_response');parts.push(part.value);}}finally{await reader?.cancel().catch(()=>{});reader?.releaseLock();}return new Response(r.status===204?null:Buffer.concat(parts),{status:r.status,headers:r.headers});};
 const providers=[createMetaProvider({graphApiVersion:options.graphApiVersion,fetchImpl:bounded}),createInstagramProvider({fetchImpl:bounded}),createThreadsProvider({fetchImpl:bounded}),createLinkedInProvider({fetchImpl:bounded}),createLinkedInProvider({id:'linkedin-pages',fetchImpl:bounded}),createBlueskyProvider({fetchImpl:bounded})];
 const firstCommentMode=options.firstCommentMode?.trim()||'off';if(!['off','active'].includes(firstCommentMode))throw Error('owned_comment_mode');
 const firstComment=firstCommentMode==='active'&&readiness.firstCommentSupported===true?createOrdinaryOwnedFirstCommentWorker({store,send:createFacebookFirstCommentSender({graphApiVersion:options.graphApiVersion,fetchImpl:options.fetchImpl??fetch})}):undefined;
 const feature=createOrdinaryOwnedV2Feature({enabled:true,firstComment,schedulingSupported:readiness.schedulingSupported===true,instagramVideoSupported:readiness.instagramVideoSupported===true,readLifetimeSeconds:options.readLifetimeSeconds,approvedCapabilities:Array.isArray(readiness.capabilities)?readiness.capabilities.filter((x):x is string=>typeof x==='string'):[],store,uploads,reads,content:createOwnedV2Content({...common,bucket:options.bucket}),resolver:createOwnedTargetResolver(options.connectionsStore,providers,{fetchImpl:bounded}),browserConfiguration:{storageOrigin:new URL(options.url).origin,bucket:options.bucket},send:createOwnedV2Sender({graphApiVersion:options.graphApiVersion,fetchImpl:options.fetchImpl}),canPublish:async(keyId,platform)=>(await options.apiKeyStore.checkPublishAttempt(keyId,platform)).ok});
 return {feature,cleanup};
}
