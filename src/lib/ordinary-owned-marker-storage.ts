/** Ordinary-only current-content replacement. No DELETE, retry or public URL.
 * A successful observation is NOT physical purge or CDN invalidation. The fixed
 * finish RPC must independently verify owner fields and current metadata. */
export type OrdinaryOwnedMarkerTarget={assetId:string;bucket:string;objectPath:string;markerId:string;mime:'image/jpeg'|'image/png'|'video/mp4';claim:string;policyVersion:string;expiresAt:number;versioningEvidence?:unknown};
export type OrdinaryOwnedMarkerEvidence={protocolVersion:1;outcome:'unknown'}|{
 protocolVersion:1;outcome:'content_replaced';bucket:string;objectPath:string;markerId:string;cleanupClaim:string;policyVersion:string;
 objectId:string;objectVersion:string;bytes:0;metadata:{ordinaryOwnedMarker:string};privateBucketVerified:true;versioningMode:'reported_disabled'|'metadata_disabled';currentOriginVerified:true;accessScopeVerified:true;
};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const extension={'image/jpeg':'jpg','image/png':'png','video/mp4':'mp4'} as const;
export function createOrdinaryOwnedMarkerStorage(options:{url:string;bucket:string;serviceRoleKey:string;policyVersion:string;fetchImpl?:typeof fetch;now?:()=>number}){
 const origin=new URL(options.url),transport=options.fetchImpl??fetch,clock=options.now??Date.now;
 const projectRef=/^([a-z0-9]{20})\.supabase\.co$/u.exec(origin.hostname)?.[1];
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.port||origin.search||origin.hash||! /^[a-z0-9][a-z0-9-]{0,62}$/u.test(options.bucket)||!options.serviceRoleKey.trim()||!options.policyVersion)throw Error('ordinary_owned_marker_config');
 const unknown:OrdinaryOwnedMarkerEvidence={protocolVersion:1,outcome:'unknown'};
 const valid=(t:OrdinaryOwnedMarkerTarget)=>{const now=clock();return uuid.test(t.assetId)&&uuid.test(t.claim)&&uuid.test(t.markerId)&&t.bucket===options.bucket&&t.policyVersion===options.policyVersion&&Object.hasOwn(extension,t.mime)&&t.objectPath===`assets/${t.assetId}.${extension[t.mime]}`&&Number.isSafeInteger(now)&&Number.isSafeInteger(t.expiresAt)&&t.expiresAt>now&&t.expiresAt<=now+120000;};
 async function json(response:Response):Promise<unknown>{
  if(!response.body)throw Error('marker_body');const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let text='',length=0,chunks=0;
  try{for(;;){const p=await reader.read();if(p.done)break;length+=p.value.byteLength;if(++chunks>256||length>16384)throw Error('marker_body_bound');text+=decoder.decode(p.value,{stream:true});}return JSON.parse(text+decoder.decode());}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 }
 return {async replaceAndObserveMarker(t:OrdinaryOwnedMarkerTarget):Promise<OrdinaryOwnedMarkerEvidence>{
  try{
   if(!valid(t))return unknown;
   const signal=AbortSignal.timeout(Math.min(30000,t.expiresAt-clock()));
   const request=async(path:string,method:'GET'|'PUT'='GET',body?:FormData)=>{
    if(!valid(t)||signal.aborted)throw Error('marker_deadline');
    return transport(origin.origin+'/storage/v1'+path,{method,body,redirect:'error',signal,headers:{authorization:`Bearer ${options.serviceRoleKey}`,apikey:options.serviceRoleKey,'cache-control':'no-cache',...(method==='PUT'?{'x-upsert':'true'}:{})}});
   };
   const bucket=async():Promise<'reported_disabled'|'metadata_disabled'|null>=>{
    const r=await request(`/bucket/${t.bucket}`);if(r.status!==200){await r.body?.cancel();return null;}const v=await json(r);
    if(!record(v)||v.id!==t.bucket||v.public!==false||v.file_size_limit!==52428800||!Array.isArray(v.allowed_mime_types)||v.allowed_mime_types.length!==3||!Object.keys(extension).every(m=>(v.allowed_mime_types as unknown[]).includes(m)))return null;
    if(v.versioning_status==='DISABLED')return 'reported_disabled';
    const p=t.versioningEvidence;
    if(v.versioning_status===undefined&&projectRef&&record(p)&&p.source==='storage-bucket-metadata'&&p.projectRef===projectRef&&p.policyVersion===t.policyVersion&&p.bucket===t.bucket&&p.versioningStatus==='DISABLED')return 'metadata_disabled';
    return null;
   };
   const infoPath=`/object/info/authenticated/${t.bucket}/${t.objectPath}`;
   const info=async()=>{const r=await request(infoPath);if(r.status===200)return {kind:'object' as const,value:await json(r)};if(r.status===400||r.status===404){const v=await json(r);if(record(v)&&v.code==='NoSuchKey'&&(r.status===404||v.statusCode===404||v.statusCode==='404'))return {kind:'absent' as const};}else await r.body?.cancel();throw Error('marker_info_unavailable');};
   const isMarker=(v:unknown):v is Record<string,unknown>=>record(v)&&typeof v.id==='string'&&uuid.test(v.id)&&typeof v.version==='string'&&uuid.test(v.version)&&v.bucket_id===t.bucket&&v.name===t.objectPath&&v.size===0&&v.content_type===t.mime&&v.content_encoding==null&&v.is_delete_marker!==true&&v.is_versioned!==true&&v.archived_at==null&&record(v.metadata)&&Object.keys(v.metadata).length===1&&v.metadata.ordinaryOwnedMarker===t.markerId;
   const mode=await bucket();if(!mode)return unknown;
   let current=await info();
   if(current.kind==='object'&&(!record(current.value)||typeof current.value.id!=='string'||!uuid.test(current.value.id)||current.value.bucket_id!==t.bucket||current.value.name!==t.objectPath||current.value.is_delete_marker===true||current.value.is_versioned===true||current.value.archived_at!=null))return unknown;
   if(current.kind!=='object'||!isMarker(current.value)){
    // Multipart's envelope is nonempty; its FILE is zero bytes. Standard Storage
    // parses metadata/contentType before the file. No placeholder image or DELETE.
    const form=new FormData();form.set('metadata',JSON.stringify({ordinaryOwnedMarker:t.markerId}));form.set('contentType',t.mime);form.set('cacheControl','0');form.set('file',new Blob([],{type:t.mime}),'marker');
    const r=await request(`/object/${t.bucket}/${t.objectPath}`,'PUT',form);if(r.status!==200&&r.status!==201){await r.body?.cancel();return unknown;}const ack=await json(r);
    if(!record(ack)||ack.Key!==`${t.bucket}/${t.objectPath}`||(ack.Id!==undefined&&(typeof ack.Id!=='string'||!uuid.test(ack.Id))))return unknown;
    current=await info();if(current.kind!=='object'||!isMarker(current.value)||(ack.Id!==undefined&&ack.Id!==current.value.id))return unknown;
   }
   if(current.kind!=='object'||!isMarker(current.value))return unknown;
   const observed=current.value;
   const body=await request(`/object/authenticated/${t.bucket}/${t.objectPath}`);
   if(body.status!==200||body.headers.get('content-length')!=='0'||body.headers.get('content-type')?.split(';')[0]!==t.mime||body.headers.has('content-encoding')){await body.body?.cancel();return unknown;}
   if(body.body){const reader=body.body.getReader();let chunks=0;try{for(;;){if(!valid(t)||signal.aborted)throw Error('marker_deadline');const p=await reader.read();if(p.done)break;if(++chunks>256||p.value.byteLength)throw Error('marker_nonempty');}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}}
   const after=await info();if(after.kind!=='object'||!isMarker(after.value)||after.value.id!==observed.id||after.value.version!==observed.version||await bucket()!==mode||!valid(t)||signal.aborted)return unknown;
   return {protocolVersion:1,outcome:'content_replaced',bucket:t.bucket,objectPath:t.objectPath,markerId:t.markerId,cleanupClaim:t.claim,policyVersion:t.policyVersion,objectId:String(observed.id),objectVersion:String(observed.version),bytes:0,metadata:{ordinaryOwnedMarker:t.markerId},privateBucketVerified:true,versioningMode:mode,currentOriginVerified:true,accessScopeVerified:true};
  }catch{return unknown;}
 }};
}
