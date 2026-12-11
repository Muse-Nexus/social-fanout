import {createSupabaseFirstCommentQuery,createSupabasePublishingReadinessReader} from './supabase-publish-command-query.js';
import type {PublishQuota} from './publish-quota.js';
import {createFacebookFirstCommentRuntime,type FirstCommentRuntimeFeature,type FirstCommentCommittedQuery,type OwnedFirstCommentPublisher} from './facebook-first-comment-runtime.js';
import {createCapturedFacebookPublisher} from '../providers/facebook-captured-publication.js';
import {createFacebookFirstCommentSender} from '../providers/facebook-first-comment.js';
export type FacebookFirstCommentReadiness={ownedImageCommentReady?:true;schemaVersion:1;coverageComplete:true;strictGuards:true;usageWritersCoordinated:true;databaseIncarnation:string;deploymentGeneration:string};
/** No production schema adopter or independent restore supplier exists yet. OFF makes zero new storage calls. */
export async function initializeFacebookFirstCommentRuntime(input:{ownedImage?:OwnedFirstCommentPublisher;mode?:string;url?:string;serviceRoleKey?:string;publishQuota?:PublishQuota;query?:FirstCommentCommittedQuery;readiness?:()=>Promise<FacebookFirstCommentReadiness>;verifyRestore?:(r:FacebookFirstCommentReadiness)=>Promise<{databaseIncarnation:string;deploymentGeneration:string;ledgerHighWatermark:string}|undefined>;graphApiVersion?:string;fetchImpl?:typeof fetch}):Promise<FirstCommentRuntimeFeature|undefined>{
 const mode=input.mode?.trim()||'off';if(mode==='off')return undefined;if(mode!=='guarded')throw Error('first_comment_invalid_mode');
 if(!input.publishQuota?.enabled||!input.verifyRestore||!input.fetchImpl||!input.graphApiVersion)throw Error('first_comment_guarded_dependencies_unavailable');
 const transport=input.url&&input.serviceRoleKey?{url:input.url,serviceRoleKey:input.serviceRoleKey,fetchImpl:input.fetchImpl}:undefined;
 const query=input.query??(transport?createSupabaseFirstCommentQuery(transport):undefined);
 const read=transport?createSupabasePublishingReadinessReader(transport):undefined;
 const readiness=input.readiness??(read?async()=>{const r=await read() as {firstComment:FacebookFirstCommentReadiness};return r.firstComment;}:undefined);
 if(!query||!readiness)throw Error('first_comment_guarded_dependencies_unavailable');
 try{const r=await readiness();const safe=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=256&&/^[A-Za-z0-9._:/-]+$/u.test(v);if(r.schemaVersion!==1||r.coverageComplete!==true||r.strictGuards!==true||r.usageWritersCoordinated!==true||!safe(r.databaseIncarnation)||!safe(r.deploymentGeneration))throw Error('coverage');const proof=await input.verifyRestore(r);if(!proof||proof.databaseIncarnation!==r.databaseIncarnation||proof.deploymentGeneration!==r.deploymentGeneration||!safe(proof.ledgerHighWatermark))throw Error('restore');return createFacebookFirstCommentRuntime({...(r.ownedImageCommentReady===true&&input.ownedImage?.protocolVersion===2?{ownedImage:input.ownedImage}:{}),query,allowDispatch:input.publishQuota.allowDispatch!==false,publish:createCapturedFacebookPublisher({graphApiVersion:input.graphApiVersion,fetchImpl:input.fetchImpl}),sendComment:createFacebookFirstCommentSender({graphApiVersion:input.graphApiVersion,fetchImpl:input.fetchImpl})});}catch{throw Error('first_comment_guarded_startup_unavailable');}
}
