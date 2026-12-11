/** Ordinary-only managed Storage removal. A successful receipt means supported
 * API absence, not forensic backend-byte erasure or provider billing relief. */
export type OrdinaryOwnedCleanupTarget={id:string;bucket:string;objectPath:string;cleanupClaim:string;expiresAt:number;versioningEvidence?:unknown};
export type OrdinaryOwnedCleanupEvidence={protocolVersion:1;outcome:'unknown'}|{
 protocolVersion:1;outcome:'api_absent';bucket:string;objectPath:string;cleanupClaim:string;
 deleteAcknowledged:boolean;objectId?:string;apiAbsenceConfirmed:true;privateBucketVerified:true;
 accessScopeVerified:true;versioningMode:'reported_disabled'|'metadata_disabled';
};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function createOrdinaryOwnedCleanupStorage(options:{url:string;bucket:string;serviceRoleKey:string;policyVersion:string;fetchImpl?:typeof fetch;now?:()=>number}){
 const origin=new URL(options.url),transport=options.fetchImpl??fetch,clock=options.now??Date.now;
 const projectRef=/^([a-z0-9]{20})\.supabase\.co$/u.exec(origin.hostname)?.[1];
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||! /^[a-z0-9][a-z0-9-]{0,62}$/u.test(options.bucket)||!options.serviceRoleKey.trim()||!options.policyVersion)throw Error('ordinary_owned_cleanup_config');
 const headers={authorization:`Bearer ${options.serviceRoleKey}`,apikey:options.serviceRoleKey,'content-type':'application/json','cache-control':'no-cache'};
 const request=(path:string,method:'GET'|'DELETE',body?:unknown)=>transport(origin.origin+'/storage/v1'+path,{method,headers,redirect:'error',signal:AbortSignal.timeout(10000),...(body===undefined?{}:{body:JSON.stringify(body)})});
 async function json(response:Response):Promise<unknown>{
  if(!response.body)throw Error('missing_body');const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0,text='';
  try{for(;;){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.byteLength;if(bytes>16384)throw Error('oversize');text+=decoder.decode(chunk.value,{stream:true});}return JSON.parse(text+decoder.decode());}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 }
 function valid(t:OrdinaryOwnedCleanupTarget){const now=clock();return uuid.test(t.id)&&uuid.test(t.cleanupClaim)&&t.bucket===options.bucket&&new RegExp(`^assets/${t.id}\\.(jpg|png|mp4)$`,'u').test(t.objectPath)&&Number.isSafeInteger(t.expiresAt)&&Number.isSafeInteger(now)&&t.expiresAt>now&&t.expiresAt<=now+120000;}
 async function bucket(t:OrdinaryOwnedCleanupTarget):Promise<'reported_disabled'|'metadata_disabled'|null>{
  const response=await request(`/bucket/${options.bucket}`,'GET');if(response.status!==200){await response.body?.cancel();return null;}const value=await json(response);
  if(!record(value)||value.id!==options.bucket||value.public!==false)return null;
  if(value.versioning_status==='DISABLED')return 'reported_disabled';
  // Never infer unavailable from an omitted optional field. This is a separate
  // fixed-RPC exact-bucket metadata observation, bound to project+policy.
  const proof=t.versioningEvidence;
  if(value.versioning_status===undefined&&projectRef&&record(proof)&&proof.source==='storage-bucket-metadata'&&proof.projectRef===projectRef&&proof.policyVersion===options.policyVersion&&proof.bucket===options.bucket&&proof.versioningStatus==='DISABLED')return 'metadata_disabled';
  return null;
 }
 async function absence(response:Response){
  if(response.status!==400&&response.status!==404){await response.body?.cancel();return false;}
  const value=await json(response);return record(value)&&value.code==='NoSuchKey'&&(response.status===404||value.statusCode==='404'||value.statusCode===404);
 }
 const object=(v:unknown,t:OrdinaryOwnedCleanupTarget)=>record(v)&&typeof v.id==='string'&&uuid.test(v.id)&&v.name===t.objectPath&&v.bucket_id===t.bucket&&v.is_versioned!==true&&v.is_delete_marker!==true&&v.archived_at==null&&(v.version==null||typeof v.version==='string'&&uuid.test(v.version));
 return {async removeAndObserveAbsent(t:OrdinaryOwnedCleanupTarget):Promise<OrdinaryOwnedCleanupEvidence>{
  const unknown:OrdinaryOwnedCleanupEvidence={protocolVersion:1,outcome:'unknown'};
  try{
   if(!valid(t))return unknown;const mode=await bucket(t);if(!mode)return unknown;
   const path=`/object/info/authenticated/${t.bucket}/${t.objectPath}`,before=await request(path,'GET');
   let acknowledged=false,objectId:string|undefined;
   if(before.status===200){
    const original=await json(before);if(!object(original,t)||!record(original)||!valid(t))return unknown;
    const removed=await request(`/object/${t.bucket}`,'DELETE',{prefixes:[t.objectPath]});if(removed.status!==200){await removed.body?.cancel();return unknown;}
    const result=await json(removed);
    if(!Array.isArray(result)||result.length!==1||!object(result[0],t)||!record(result[0])||result[0].id!==original.id||(result[0].version??null)!==(original.version??null))return unknown;
    acknowledged=true;objectId=String(original.id);
    if(!await absence(await request(path,'GET')))return unknown;
   }else if(!await absence(before))return unknown;
   // A lost previous DELETE/settlement can safely reconcile here without
   // inventing an acknowledgement or repeating a mutation of an absent path.
   const afterMode=await bucket(t);if(afterMode!==mode)return unknown;
   return {protocolVersion:1,outcome:'api_absent',bucket:t.bucket,objectPath:t.objectPath,cleanupClaim:t.cleanupClaim,deleteAcknowledged:acknowledged,...(objectId?{objectId}:{}),apiAbsenceConfirmed:true,privateBucketVerified:true,accessScopeVerified:true,versioningMode:mode};
  }catch{return unknown;}
 }};
}
