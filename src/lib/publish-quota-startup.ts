import {createSupabasePublishQuotaQuery,createSupabasePublishingReadinessReader} from './supabase-publish-command-query.js';
import {createPublishQuota,type PublishQuota,type PublishQuotaQuery} from './publish-quota.js';
import {QUOTA_POLICY_HASH} from './publish-quota-policy.js';
export type PublishQuotaReadiness={protocolVersion:1;policyHash:string;usageWriteGuard:true;writersCoordinated:true;databaseIncarnation:string;deploymentGeneration:string};
/** Source-only adoption: OFF never probes schema; no production readiness/restore supplier is installed. */
export async function initializePublishQuota(input:{mode?:string;url?:string;serviceRoleKey?:string;fetchImpl?:typeof fetch;query?:PublishQuotaQuery;readiness?:()=>Promise<PublishQuotaReadiness>;verifyRestore?:(r:PublishQuotaReadiness)=>Promise<{databaseIncarnation:string;deploymentGeneration:string;ledgerHighWatermark:string}|undefined>;now?:()=>number}):Promise<PublishQuota|undefined>{
 const mode=input.mode?.trim()||'off';if(mode==='off')return undefined;if(mode!=='guarded'&&mode!=='hold')throw Error('quota_invalid_mode');
 if(!input.verifyRestore)throw Error('quota_guarded_dependencies_unavailable');
 const transport=input.url&&input.serviceRoleKey?{url:input.url,serviceRoleKey:input.serviceRoleKey,fetchImpl:input.fetchImpl}:undefined;
 const query=input.query??(transport?createSupabasePublishQuotaQuery(transport):undefined);
 const read=transport?createSupabasePublishingReadinessReader(transport):undefined;
 const readiness=input.readiness??(read?async()=>{const r=await read() as {quota:PublishQuotaReadiness};return r.quota;}:undefined);
 if(!query||!readiness)throw Error('quota_guarded_dependencies_unavailable');
 const safe=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9._:/-]{1,256}$/u.test(v);
 try{const r=await readiness();if(r.protocolVersion!==1||r.policyHash!==QUOTA_POLICY_HASH||r.usageWriteGuard!==true||r.writersCoordinated!==true||!safe(r.databaseIncarnation)||!safe(r.deploymentGeneration))throw Error('readiness');const p=await input.verifyRestore(r);if(!p||p.databaseIncarnation!==r.databaseIncarnation||p.deploymentGeneration!==r.deploymentGeneration||!safe(p.ledgerHighWatermark))throw Error('restore');return createPublishQuota({query,now:input.now,allowDispatch:mode==='guarded'});}catch{throw Error('quota_guarded_startup_unavailable');}
}
