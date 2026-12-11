import {describe,it,expect,vi} from 'vitest';
import {createOrdinaryOwnedMarkerStorage,type OrdinaryOwnedMarkerTarget} from '../src/lib/ordinary-owned-marker-storage.js';
const origin='https://abcdefghijklmnopqrst.supabase.co',bucket='synthetic-private',policyVersion='marker-v1';
const id='11111111-1111-4111-8111-111111111111',claim='22222222-2222-4222-8222-222222222222',markerId='33333333-3333-4333-8333-333333333333',objectId='44444444-4444-4444-8444-444444444444',version='55555555-5555-4555-8555-555555555555';
const now=1700000000000;
const target:OrdinaryOwnedMarkerTarget={assetId:id,bucket,objectPath:`assets/${id}.png`,markerId,mime:'image/png',claim,policyVersion,expiresAt:now+120000};
const metadata=()=>({ordinaryOwnedMarker:markerId});
const bucketInfo=()=>({id:bucket,public:false,file_size_limit:52428800,allowed_mime_types:['image/jpeg','image/png','video/mp4'],versioning_status:'DISABLED'});
const original=()=>({id:objectId,version,bucket_id:bucket,name:target.objectPath,size:123,content_type:'image/png',metadata:{subject:'must disappear'},is_delete_marker:false,is_versioned:false});
const marker=()=>({...original(),size:0,metadata:metadata()});
const json=(v:unknown,status=200)=>Response.json(v,{status});
const empty=()=>new Response(new Uint8Array(),{headers:{'content-length':'0','content-type':'image/png'}});
function fixture(responses:Array<Response|Error>,override:Partial<Parameters<typeof createOrdinaryOwnedMarkerStorage>[0]>={}){
 const fetchImpl=vi.fn<typeof fetch>(async()=>{const next=responses.shift();if(next instanceof Error)throw next;if(!next)throw Error('unexpected request');return next;});
 const storage=createOrdinaryOwnedMarkerStorage({url:origin,bucket,policyVersion,serviceRoleKey:'synthetic-server-key',fetchImpl,now:()=>now,...override});
 return {fetchImpl,storage};
}
const success=()=>[json(bucketInfo()),json(original()),json({Key:`${bucket}/${target.objectPath}`,Id:objectId}),json(marker()),empty(),json(marker()),json(bucketInfo())];
describe('ordinary marker Storage contract',()=>{
 it('replaces current bytes with a multipart zero-byte marker and reports only current-content evidence',async()=>{
  const f=fixture(success());const result=await f.storage.replaceAndObserveMarker(target);
  expect(result).toEqual({protocolVersion:1,outcome:'content_replaced',bucket,objectPath:target.objectPath,markerId,cleanupClaim:claim,policyVersion,objectId,objectVersion:version,bytes:0,metadata:metadata(),privateBucketVerified:true,versioningMode:'reported_disabled',currentOriginVerified:true,accessScopeVerified:true});
  const put=f.fetchImpl.mock.calls.filter(([,init])=>init?.method==='PUT');expect(put).toHaveLength(1);expect(f.fetchImpl.mock.calls.some(([,i])=>i?.method==='DELETE')).toBe(false);
  const form=put[0][1]?.body as FormData;expect([...form.keys()]).toEqual(['metadata','contentType','cacheControl','file']);expect(form.get('metadata')).toBe(JSON.stringify(metadata()));expect(form.get('contentType')).toBe('image/png');expect(form.get('cacheControl')).toBe('0');expect((form.get('file') as Blob).size).toBe(0);expect((form.get('file') as Blob).type).toBe('image/png');
  for(const [url,init] of f.fetchImpl.mock.calls){expect(String(url).startsWith(origin+'/storage/v1/')).toBe(true);expect(init?.redirect).toBe('error');expect(init?.signal).toBeInstanceOf(AbortSignal);expect(init?.headers).not.toHaveProperty('content-type');}
  expect(JSON.stringify(result)).not.toMatch(/ownerId|owner|synthetic-server-key|https:/);
 });
 it('reconciles an already-current marker without another mutation',async()=>{
  const f=fixture([json(bucketInfo()),json(marker()),empty(),json(marker()),json(bucketInfo())]);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('content_replaced');expect(f.fetchImpl.mock.calls.every(([,i])=>i?.method==='GET')).toBe(true);
 });
 it('creates a marker over exactly authenticated API absence without DELETE',async()=>{
  const list=success();list[1]=json({code:'NoSuchKey',statusCode:'404'},400);const f=fixture(list);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('content_replaced');expect(f.fetchImpl.mock.calls.filter(([,i])=>i?.method==='PUT')).toHaveLength(1);
 });
 it('never claims success or repeats a lost upsert',async()=>{
  const f=fixture([json(bucketInfo()),json(original()),Error('lost mutation')]);expect(await f.storage.replaceAndObserveMarker(target)).toEqual({protocolVersion:1,outcome:'unknown'});expect(f.fetchImpl).toHaveBeenCalledTimes(3);
 });
 it.each([
  {bucket:'foreign'}, {objectPath:'assets/other.png'}, {claim:'bad'}, {markerId:'bad'}, {policyVersion:'other'}, {expiresAt:now}, {expiresAt:now+120001}, {mime:'text/html'},
 ])('rejects invalid claim binding before any network call %j',async patch=>{
  const f=fixture([]);expect((await f.storage.replaceAndObserveMarker({...target,...patch} as OrdinaryOwnedMarkerTarget)).outcome).toBe('unknown');expect(f.fetchImpl).not.toHaveBeenCalled();
 });
 it.each([{public:true},{versioning_status:'ENABLED'},{versioning_status:'SUSPENDED'},{versioning_status:undefined},{file_size_limit:1},{allowed_mime_types:['image/png']}])('holds on unproven bucket contract %j',async change=>{
  const f=fixture([json({...bucketInfo(),...change})]);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('unknown');expect(f.fetchImpl).toHaveBeenCalledTimes(1);
 });
 it('accepts omitted REST versioning only with exact fixed metadata proof, never missing means disabled',async()=>{
  const list=success();list[0]=json({...bucketInfo(),versioning_status:undefined});list[6]=json({...bucketInfo(),versioning_status:undefined});const f=fixture(list);const proof={source:'storage-bucket-metadata',projectRef:'abcdefghijklmnopqrst',policyVersion,bucket,versioningStatus:'DISABLED'};
  expect(await f.storage.replaceAndObserveMarker({...target,versioningEvidence:proof})).toMatchObject({outcome:'content_replaced',versioningMode:'metadata_disabled'});
 });
 it.each(['projectRef','policyVersion','bucket','versioningStatus'])('rejects mismatched metadata fallback %s',async field=>{
  const proof={source:'storage-bucket-metadata',projectRef:'abcdefghijklmnopqrst',policyVersion,bucket,versioningStatus:'DISABLED',[field]:'wrong'};const f=fixture([json({...bucketInfo(),versioning_status:undefined})]);expect((await f.storage.replaceAndObserveMarker({...target,versioningEvidence:proof})).outcome).toBe('unknown');expect(f.fetchImpl).toHaveBeenCalledTimes(1);
 });
 it.each([{name:'foreign'}, {bucket_id:'foreign'}, {is_delete_marker:true}, {is_versioned:true}, {archived_at:'2026-01-01'}])('does not mutate an invalid original object response %j',async change=>{
  const f=fixture([json(bucketInfo()),json({...original(),...change})]);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('unknown');expect(f.fetchImpl).toHaveBeenCalledTimes(2);
 });
 it.each([{size:1},{metadata:{ordinaryOwnedMarker:markerId,subject:'leftover'}},{metadata:{}},{content_type:'text/html'},{version:'bad'},{content_encoding:'gzip'}])('requires exact marker metadata after replacement %j',async change=>{
  const list=success();list[3]=json({...marker(),...change});const f=fixture(list);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('unknown');expect(f.fetchImpl.mock.calls.filter(([,i])=>i?.method==='PUT')).toHaveLength(1);
 });
 it.each(['nonempty','missing-length','encoded','wrong-mime','redirect'])('rejects non-proven current bytes %s',async failure=>{
  const list=success();list[4]=failure==='nonempty'?new Response('x',{headers:{'content-length':'0','content-type':'image/png'}}):failure==='missing-length'?new Response(null,{headers:{'content-type':'image/png'}}):failure==='encoded'?new Response(null,{headers:{'content-length':'0','content-type':'image/png','content-encoding':'gzip'}}):failure==='wrong-mime'?new Response(null,{headers:{'content-length':'0','content-type':'image/jpeg'}}):new Response(null,{status:302});
  const f=fixture(list);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('unknown');
 });
 it('refuses a version change between current-byte and final metadata observations',async()=>{
  const list=success();list[5]=json({...marker(),version:'66666666-6666-4666-8666-666666666666'});const f=fixture(list);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('unknown');
 });
 it('rechecks bucket privacy after byte proof',async()=>{const list=success();list[6]=json({...bucketInfo(),public:true});const f=fixture(list);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('unknown');});
 it.each([new Response('x'.repeat(16385)),new Response(new Uint8Array([0xff])),new Response('not json')])('bounds and validates metadata responses',async response=>{const f=fixture([response]);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('unknown');expect(f.fetchImpl).toHaveBeenCalledTimes(1);});
 it('does not treat arbitrary 404 as authenticated absence',async()=>{const f=fixture([json(bucketInfo()),json({error:'not found'},404)]);expect((await f.storage.replaceAndObserveMarker(target)).outcome).toBe('unknown');expect(f.fetchImpl).toHaveBeenCalledTimes(2);});
 it.each(['http://fixture.invalid','https://name:secret@fixture.invalid','https://fixture.invalid/path','https://fixture.invalid?secret=x','https://fixture.invalid#x','https://fixture.invalid:444'])('rejects ambiguous configured origins %s',url=>{expect(()=>fixture([],{url})).toThrow('ordinary_owned_marker_config');});
});
