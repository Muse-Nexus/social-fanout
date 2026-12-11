import {createOrdinaryOwnedStore} from './ordinary-owned-store.js';
import {createOrdinaryOwnedFeature,type OrdinaryOwnedFeature} from './ordinary-owned-feature.js';
import {createSupabaseMediaUploadStorage} from './supabase-media-upload-storage.js';
import {createSupabaseMediaReadStorage} from './supabase-media-read-storage.js';
import {createOrdinaryOwnedFacebookSender} from '../providers/ordinary-owned-facebook.js';
import {createOrdinaryOwnedCleanupStorage} from './ordinary-owned-cleanup-storage.js';
import {randomUUID} from 'node:crypto';
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
/** OFF is zero I/O. ACTIVE requires an explicitly reviewed current-deployment
 * policy; HOLD prevents new work but retains cleanup obligations. No restore
 * witness, migrations, grants, bucket creation or operator enrollment here. */
export async function initializeOrdinaryOwnedMedia(options:{mode?:string;url?:string;serviceRoleKey?:string;bucket?:string;policyVersion?:string;readLifetimeSeconds?:number;graphApiVersion:string;guardedEnabled?:boolean;fetchImpl?:typeof fetch}):Promise<{feature?:OrdinaryOwnedFeature;cleanup?:{runOnce():Promise<void>}}>{
 if(options.mode===undefined||options.mode==='off')return {};
 if(!['active','hold'].includes(options.mode)||!options.url||!options.serviceRoleKey||!options.bucket||!options.policyVersion||!Number.isSafeInteger(options.readLifetimeSeconds)||options.readLifetimeSeconds!<120||options.readLifetimeSeconds!>86400)throw Error('ordinary_owned_configuration_unavailable');
 const common={url:options.url,serviceRoleKey:options.serviceRoleKey,fetchImpl:options.fetchImpl};
 const projectRef=/^([a-z0-9]{20})\.supabase\.co$/u.exec(new URL(options.url).hostname)?.[1];
 const store=createOrdinaryOwnedStore(common),configured={bucket:options.bucket,readLifetimeSeconds:options.readLifetimeSeconds,policyVersion:options.policyVersion};
 const readiness=await store.call('readiness',configured);
 if(!record(readiness)||readiness.schemaVersion!==1)throw Error('ordinary_owned_readiness_unavailable');
 const storage=createOrdinaryOwnedCleanupStorage({...common,bucket:options.bucket,policyVersion:options.policyVersion});let running=false;
 const cleanup={async runOnce(){if(running)return;running=true;try{
  const page=await store.call('cleanup_due');if(!record(page)||!Array.isArray(page.items)||page.items.length>100)throw Error('ordinary_owned_cleanup_invalid');
  for(const item of page.items){if(!record(item)||typeof item.id!=='string'||item.bucket!==options.bucket)continue;const claim=randomUUID();
   try{const admitted=await store.call('cleanup_begin',{assetId:item.id,claim,projectRef,policyVersion:options.policyVersion});if(!record(admitted)||typeof admitted.assetId!=='string'||admitted.assetId!==item.id||admitted.bucket!==options.bucket||typeof admitted.objectPath!=='string'||!Number.isSafeInteger(admitted.expiresAt))continue;
    const evidence=await storage.removeAndObserveAbsent({id:admitted.assetId,bucket:options.bucket!,objectPath:admitted.objectPath,cleanupClaim:claim,expiresAt:Number(admitted.expiresAt),versioningEvidence:admitted.versioningEvidence});
    await store.call('cleanup_finish',{assetId:item.id,claim,evidence});
   }catch{/* Durable cleanup obligation stays pending; next tick reconciles, never sends. */}
  }
 }finally{running=false;}}};
 if(options.mode==='hold'||options.guardedEnabled||readiness.available!==true||readiness.bucket!==options.bucket||readiness.readLifetimeSeconds!==options.readLifetimeSeconds||readiness.policyVersion!==options.policyVersion)return {cleanup};
 const uploads=createSupabaseMediaUploadStorage({...common,bucket:options.bucket,enabled:true,requireBoundTokenClaims:true});
 const reads=createSupabaseMediaReadStorage({...common,bucket:options.bucket,enabled:true,readLifetimeSeconds:options.readLifetimeSeconds!});
 const feature=createOrdinaryOwnedFeature({enabled:true,store,uploads,reads,browserConfiguration:{storageOrigin:new URL(options.url).origin,bucket:options.bucket},send:createOrdinaryOwnedFacebookSender({graphApiVersion:options.graphApiVersion,fetchImpl:options.fetchImpl})});
 return {feature,cleanup};
}
