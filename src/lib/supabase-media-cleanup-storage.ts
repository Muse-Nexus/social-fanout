/** Fixed-origin, single-delete storage transport. Caller MUST durably admit deletion
 * before invoking this adapter. No retry, listing, wildcard, or bucket deletion. */
export type MediaCleanupTarget = { id: string; bucket: string; objectPath: string; cleanupClaim: string; expiresAt: number };
export type MediaCleanupEvidence = {protocolVersion:2;outcome:'unknown'} | {
 protocolVersion:2;outcome:'deleted_absent';bucket:string;objectPath:string;cleanupClaim:string;objectId:string;
 deleteAcknowledged:true;absenceConfirmed:true;privateBucketVerified:true;accessScopeVerified:true;
};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function createSupabaseMediaCleanupStorage(options:{enabled?:boolean;url:string;bucket:string;serviceRoleKey:string;fetchImpl?:typeof fetch;now?:()=>number}) {
 const origin=new URL(options.url),transport=options.fetchImpl??fetch,now=options.now??Date.now;
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||
 !/^[a-z0-9][a-z0-9-]{0,62}$/.test(options.bucket)||!options.serviceRoleKey.trim()||options.serviceRoleKey.length>8192||/[\x00-\x20\x7f]/.test(options.serviceRoleKey))throw Error('Invalid cleanup storage configuration');
 const headers={authorization:`Bearer ${options.serviceRoleKey}`,apikey:options.serviceRoleKey,'content-type':'application/json'};
 async function request(path:string,method:'GET'|'DELETE',body?:unknown){return transport(`${origin.origin}/storage/v1${path}`,{method,headers,redirect:'error',signal:AbortSignal.timeout(10000),...(body===undefined?{}:{body:JSON.stringify(body)})});}
 async function json(response:Response):Promise<unknown>{
  if(!response.body)throw Error('Invalid storage response');
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0,text='';
  try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.length;if(bytes>16384)throw Error('Invalid storage response');text+=decoder.decode(part.value,{stream:true});}return JSON.parse(text+decoder.decode());}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 }
 async function privateBucket(){const response=await request(`/bucket/${options.bucket}`,'GET');if(response.status!==200){await response.body?.cancel();return false;}const value=await json(response);
  // Explicit disabled versioning prevents a delete marker being mistaken for freed bytes.
  return record(value)&&value.id===options.bucket&&value.public===false&&value.versioning_status==='DISABLED';}
 function valid(target:MediaCleanupTarget){const time=now();return options.enabled===true&&uuid.test(target.id)&&uuid.test(target.cleanupClaim)&&target.bucket===options.bucket&&
  target.objectPath.match(/^assets\/[0-9a-f-]+\.(jpg|png|mp4)$/i)!==null&&target.objectPath.startsWith(`assets/${target.id}.`)&&Number.isSafeInteger(time)&&time>=0&&time<=8640000000000000&&Number.isSafeInteger(target.expiresAt)&&target.expiresAt>time&&target.expiresAt-time<=120000;}
 return {async removeAndConfirmAbsent(target:MediaCleanupTarget):Promise<MediaCleanupEvidence>{
  const unknown:MediaCleanupEvidence={protocolVersion:2,outcome:'unknown'};
  try{
   if(!valid(target)||!await privateBucket())return unknown;
   const infoPath=`/object/info/authenticated/${options.bucket}/${target.objectPath}`;
   const before=await request(infoPath,'GET');if(before.status!==200){await before.body?.cancel();return unknown;}
   const object=await json(before);
   if(!record(object)||typeof object.id!=='string'||!uuid.test(object.id)||object.name!==target.objectPath||object.bucket_id!==options.bucket||object.is_versioned===true||object.is_delete_marker===true||object.archived_at!=null||(object.version!=null&&(typeof object.version!=='string'||!uuid.test(object.version)))||(object.is_versioned!==undefined&&object.is_versioned!==false)||(object.is_delete_marker!==undefined&&object.is_delete_marker!==false))return unknown;
   // Recheck expiry immediately before the only external mutation.
   if(!valid(target))return unknown;
   const removed=await request(`/object/${options.bucket}`,'DELETE',{prefixes:[target.objectPath]});
   if(removed.status!==200){await removed.body?.cancel();return unknown;}
   const receipt=await json(removed);
   if(!Array.isArray(receipt)||receipt.length!==1||!record(receipt[0])||receipt[0].id!==object.id||receipt[0].name!==target.objectPath||receipt[0].bucket_id!==options.bucket||receipt[0].is_delete_marker===true||receipt[0].is_versioned===true||(receipt[0].version??null)!==(object.version??null)||(receipt[0].is_versioned!==undefined&&receipt[0].is_versioned!==false)||(receipt[0].is_delete_marker!==undefined&&receipt[0].is_delete_marker!==false))return unknown;
   const after=await request(infoPath,'GET');if(after.status!==404){await after.body?.cancel();return unknown;}
   const absence=await json(after);
   if(!record(absence)||absence.code!=='NoSuchKey'||!await privateBucket())return unknown;
   return {protocolVersion:2,outcome:'deleted_absent',bucket:target.bucket,objectPath:target.objectPath,cleanupClaim:target.cleanupClaim,objectId:object.id,
    deleteAcknowledged:true,absenceConfirmed:true,privateBucketVerified:true,accessScopeVerified:true};
  }catch{return unknown;}
 }};
}
