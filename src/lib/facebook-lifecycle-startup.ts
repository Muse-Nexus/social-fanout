import type {FacebookOAuthEnrollmentApps} from './facebook-oauth-enrollment.js';
import {createFacebookLifecycleCoordinator,type FacebookLifecycleCoordinator,type FacebookLifecycleReadiness,type FacebookLifecycleAttestation,type LifecycleRpc} from './facebook-lifecycle-coordinator.js';
import {createSupabaseFacebookLifecycleRpc} from './supabase-facebook-lifecycle-store.js';
/** No attestation provider is installed yet. A DB-restored flag or environment Boolean is not proof. */
export async function initializeFacebookLifecycle(options:{erasurePolicyVersion?:string;oauthApps?:FacebookOAuthEnrollmentApps;mode?:string;url?:string;serviceRoleKey?:string;rpc?:LifecycleRpc;
 verifyStartupAttestation?:(readiness:FacebookLifecycleReadiness)=>Promise<FacebookLifecycleAttestation|undefined>;
}):Promise<FacebookLifecycleCoordinator|undefined> {
 const mode=options.mode?.trim()||'off';
 if(mode==='off')return undefined; // Absolutely no new-schema/readiness request in current production.
 if(mode!=='guarded')throw Error('facebook_lifecycle_invalid_mode');
 if(!options.verifyStartupAttestation)throw Error('facebook_lifecycle_startup_attestation_required');
 if(!options.rpc&&(!options.url||!options.serviceRoleKey))throw Error('facebook_lifecycle_durable_storage_required');
 const boundedIdentity=(value:unknown,max=160):value is string=>typeof value==='string'&&value.length>=1&&value.length<=max&&/^[A-Za-z0-9._:/-]+$/u.test(value);
 const rpc=options.rpc??createSupabaseFacebookLifecycleRpc({url:options.url!,serviceRoleKey:options.serviceRoleKey!});
 try{
  const r=await rpc('fb_lifecycle_readiness',{}) as FacebookLifecycleReadiness;
  if(!r||r.schemaVersion!==1||r.strictGuards!==true||r.coverageComplete!==true||!boundedIdentity(r.databaseIncarnation)||!boundedIdentity(r.deploymentGeneration))throw Error('not_ready');
  const readiness:FacebookLifecycleReadiness={schemaVersion:1,strictGuards:true,coverageComplete:true,databaseIncarnation:r.databaseIncarnation,deploymentGeneration:r.deploymentGeneration};
  const proof=await options.verifyStartupAttestation(readiness);
  if(!proof||proof.databaseIncarnation!==r.databaseIncarnation||proof.deploymentGeneration!==r.deploymentGeneration||!boundedIdentity(proof.ledgerHighWatermark,256))throw Error('unattested');
  return createFacebookLifecycleCoordinator(rpc,options.oauthApps,options.erasurePolicyVersion);
 }catch{throw Error('facebook_lifecycle_guarded_startup_unavailable');}
}
