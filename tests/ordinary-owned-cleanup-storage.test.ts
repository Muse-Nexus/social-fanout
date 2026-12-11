import {it,expect,vi} from 'vitest';
import {createOrdinaryOwnedCleanupStorage} from '../src/lib/ordinary-owned-cleanup-storage.js';
const id='11111111-1111-4111-8111-111111111111',claim='22222222-2222-4222-8222-222222222222',bucket='private-fixture',path=`assets/${id}.jpg`,projectRef='abcdefghijklmnopqrst';
const target={id,bucket,objectPath:path,cleanupClaim:claim,expiresAt:100000};
const object={id:'33333333-3333-4333-8333-333333333333',name:path,bucket_id:bucket,version:'44444444-4444-4444-8444-444444444444',is_versioned:false,is_delete_marker:false};
const privateBucket={id:bucket,public:false,versioning_status:'DISABLED'};
const proof={source:'storage-bucket-metadata',projectRef,policyVersion:'policy-v1',bucket,versioningStatus:'DISABLED'};
function setup(responses:Response[]){const fetchImpl=vi.fn<typeof fetch>(async()=>{const r=responses.shift();if(!r)throw Error('extra request');return r;});return {fetchImpl,storage:createOrdinaryOwnedCleanupStorage({url:`https://${projectRef}.supabase.co`,bucket,serviceRoleKey:'synthetic-service-role',policyVersion:'policy-v1',fetchImpl,now:()=>1000})};}
const json=(value:unknown,status=200)=>Response.json(value,{status});
it('acknowledges exact API deletion without claiming physical purge',async()=>{
 const {storage,fetchImpl}=setup([json(privateBucket),json(object),json([object]),json({code:'NoSuchKey'},404),json(privateBucket)]);
 const result=await storage.removeAndObserveAbsent(target);expect(result).toMatchObject({outcome:'api_absent',deleteAcknowledged:true,objectId:object.id,apiAbsenceConfirmed:true});expect(result).not.toHaveProperty('physicalErasureConfirmed');expect(fetchImpl.mock.calls.filter(c=>c[1]?.method==='DELETE')).toHaveLength(1);
});
it.each([404,400])('reconciles already absent structured status %s without DELETE',async(status)=>{
 const {storage,fetchImpl}=setup([json(privateBucket),json({code:'NoSuchKey',statusCode:'404'},status),json(privateBucket)]);expect(await storage.removeAndObserveAbsent(target)).toMatchObject({outcome:'api_absent',deleteAcknowledged:false});expect(fetchImpl.mock.calls.some(c=>c[1]?.method==='DELETE')).toBe(false);
});
it.each([[404,{message:'Not found'}],[400,{code:'NoSuchKey'}],[403,{code:'NoSuchKey',statusCode:'404'}],[404,{code:'NoSuchBucket'}]])('ambiguous or forbidden absence stays unknown (%s)',async(status,value)=>{
 const {storage}=setup([json(privateBucket),json(value,status as number)]);expect(await storage.removeAndObserveAbsent(target)).toEqual({protocolVersion:1,outcome:'unknown'});
});
it('missing optional versioning status is not itself disabled evidence',async()=>{
 const {storage,fetchImpl}=setup([json({id:bucket,public:false})]);expect(await storage.removeAndObserveAbsent(target)).toEqual({protocolVersion:1,outcome:'unknown'});expect(fetchImpl).toHaveBeenCalledTimes(1);
});
it('fresh exact-bucket metadata evidence supports omitted REST optional field',async()=>{
 const b={id:bucket,public:false};const {storage}=setup([json(b),json({code:'NoSuchKey'},404),json(b)]);expect(await storage.removeAndObserveAbsent({...target,versioningEvidence:proof})).toMatchObject({outcome:'api_absent',versioningMode:'metadata_disabled'});
});
it.each([{projectRef:'wrong'},{policyVersion:'old'},{bucket:'other'},{versioningStatus:'ENABLED'},{source:'unverified'}])('mismatched metadata evidence cannot authorize omission (%j)',async(patch)=>{
 const {storage}=setup([json({id:bucket,public:false})]);expect(await storage.removeAndObserveAbsent({...target,versioningEvidence:{...proof,...patch}})).toEqual({protocolVersion:1,outcome:'unknown'});
});
it('explicit versioning cannot be overridden by old metadata evidence',async()=>{
 const {storage}=setup([json({...privateBucket,versioning_status:'ENABLED'})]);expect(await storage.removeAndObserveAbsent({...target,versioningEvidence:proof})).toEqual({protocolVersion:1,outcome:'unknown'});
});
it('wrong DELETE receipt remains unknown',async()=>{
 const {storage}=setup([json(privateBucket),json(object),json([{...object,name:'other'}])]);expect(await storage.removeAndObserveAbsent(target)).toEqual({protocolVersion:1,outcome:'unknown'});
});
it('lost DELETE response never causes an in-call resend',async()=>{
 const {storage,fetchImpl}=setup([json(privateBucket),json(object)]);expect(await storage.removeAndObserveAbsent(target)).toEqual({protocolVersion:1,outcome:'unknown'});expect(fetchImpl.mock.calls.filter(c=>c[1]?.method==='DELETE')).toHaveLength(1);
});
it('foreign path and expired claim do not reach Storage',async()=>{
 const {storage,fetchImpl}=setup([]);expect(await storage.removeAndObserveAbsent({...target,objectPath:'assets/foreign.jpg'})).toEqual({protocolVersion:1,outcome:'unknown'});expect(await storage.removeAndObserveAbsent({...target,expiresAt:1})).toEqual({protocolVersion:1,outcome:'unknown'});expect(fetchImpl).not.toHaveBeenCalled();
});
