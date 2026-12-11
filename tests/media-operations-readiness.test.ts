import {describe,it,expect,vi} from 'vitest';
import {readMediaOperationsAdmission} from '../src/lib/media-operations-readiness.js';
import {createMediaUploadFeature} from '../src/lib/media-upload-feature.js';
const options={enabled:true,lifecycleReady:true,quotaReady:true,url:'https://storage.example',serviceRoleKey:'synthetic',policyVersion:'fixture-only-v1',bucket:'private-media',readLifetimeSeconds:120};
describe('media operations production readiness boundary',()=>{
 it('OFF and incomplete shared prerequisites make no schema/network call',async()=>{const fetchImpl=vi.fn();for(const delta of [{enabled:false},{lifecycleReady:false},{quotaReady:false},{policyVersion:undefined}])expect(await readMediaOperationsAdmission({...options,...delta,fetchImpl})).toBeUndefined();expect(fetchImpl).not.toHaveBeenCalled();});
 it('installed but incomplete coverage is unavailable, with no secret projection',async()=>{const fetchImpl=vi.fn(async()=>new Response(JSON.stringify({protocolVersion:2,ready:false,policyVersion:options.policyVersion,bucket:options.bucket,readLifetimeSeconds:120})));expect(await readMediaOperationsAdmission({...options,fetchImpl})).toBeUndefined();});
 it('accepts only exact configured safe projection and fixed RPC',async()=>{const fetchImpl=vi.fn(async(_input:RequestInfo|URL,_init?:RequestInit)=>new Response(JSON.stringify({protocolVersion:2,ready:true,policyVersion:options.policyVersion,bucket:options.bucket,readLifetimeSeconds:120,secret:'must-not-project'})));expect(await readMediaOperationsAdmission({...options,fetchImpl})).toEqual({protocolVersion:2,policyVersion:options.policyVersion,bucket:options.bucket,readLifetimeSeconds:120});expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://storage.example/rest/v1/rpc/media_operations_ready');});
 it('mismatch and malformed replies fail closed',async()=>{for(const value of [{protocolVersion:1,ready:true},{protocolVersion:2,ready:true,policyVersion:'foreign',bucket:options.bucket,readLifetimeSeconds:120}])expect(await readMediaOperationsAdmission({...options,fetchImpl:async()=>new Response(JSON.stringify(value))})).toBeUndefined();});
 it('factory enabled flag and valid pilot configuration alone cannot activate operations',()=>{expect(createMediaUploadFeature({enabled:true,url:options.url,serviceRoleKey:options.serviceRoleKey,bucket:options.bucket,ownerBytes:52428800,globalBytes:52428800,pendingPerOwner:1,readLifetimeSeconds:120,allowedOwnerKeyIds:['key'],graphApiVersion:'v24.0'})).toBeUndefined();});
});

describe('factory historical worker pilot boundary',()=>{
 it('advances bounded global cursor without claiming foreign owners',async()=>{
  const calls:Array<{url:string;body:Record<string,unknown>}>=[];const cursor='81000000-0000-4000-8000-000000000001';
  const fetchImpl:typeof fetch=async(input,init)=>{const url=String(input),body=JSON.parse(String(init?.body));calls.push({url,body});if(body.p_after===cursor)return new Response(JSON.stringify({items:[],nextCursor:null}));if(url.endsWith('/media_receipt_due'))return new Response(JSON.stringify({items:[{ownerKeyId:'foreign',jobId:cursor}],nextCursor:cursor}));if(url.endsWith('/media_cleanup_due'))return new Response(JSON.stringify({items:[{ownerKeyId:'foreign',assetId:cursor}],nextCursor:cursor}));throw Error('Forbidden non-pilot operation');};
  const feature=createMediaUploadFeature({enabled:true,url:options.url,serviceRoleKey:options.serviceRoleKey,bucket:options.bucket,ownerBytes:52428800,globalBytes:52428800,pendingPerOwner:1,readLifetimeSeconds:120,allowedOwnerKeyIds:['key'],graphApiVersion:'v24.0',operationsAdmission:{protocolVersion:2,policyVersion:options.policyVersion,bucket:options.bucket,readLifetimeSeconds:120},fetchImpl});
  expect(feature).toBeDefined();await feature!.receipts!.tick();await feature!.cleanup!.runOnce();await feature!.receipts!.tick();await feature!.cleanup!.runOnce();
  expect(calls).toHaveLength(4);expect(calls.every(c=>c.url.endsWith('_due'))).toBe(true);expect(calls.slice(2).every(c=>c.body.p_after===cursor)).toBe(true);
 });
});

describe('actual guarded capability projection',()=>{
 it('offers only Facebook single image and rejects video before reservation or signing',async()=>{
  const [{default:express},{default:supertest},{createMediaAssetsRouter}]=await Promise.all([import('express'),import('supertest'),import('../src/routes/media-assets.js')]);
  const fetchImpl=vi.fn(async()=>{throw Error('must not reach storage');});
  const feature=createMediaUploadFeature({enabled:true,url:options.url,serviceRoleKey:options.serviceRoleKey,bucket:options.bucket,ownerBytes:52428800,globalBytes:52428800,pendingPerOwner:1,readLifetimeSeconds:120,allowedOwnerKeyIds:['key'],graphApiVersion:'v24.0',operationsAdmission:{protocolVersion:2,policyVersion:options.policyVersion,bucket:options.bucket,readLifetimeSeconds:120},fetchImpl});
  expect(feature).toBeDefined();const app=express();app.use(express.json());app.use((req,_res,next)=>{req.apiKeyRecordId='key';next();});app.use(createMediaAssetsRouter(feature!.route));
  const config=await supertest(app).get('/v1/media-assets/config').expect(200);expect(config.body.available).toBe(true);
  const enabled=config.body.destinations.filter((v:{imageMaxCount:number;videoMaxCount:number})=>v.imageMaxCount>0||v.videoMaxCount>0);expect(enabled).toHaveLength(1);expect(enabled[0]).toMatchObject({provider:'meta',platform:'facebook',imageMaxCount:1,videoMaxCount:0});
  const rejected=await supertest(app).post('/v1/media-assets').send({mime:'video/mp4',bytes:1000}).expect(422);expect(rejected.body.error.code).toBe('upload_format_unavailable');expect(fetchImpl).not.toHaveBeenCalled();
 });
});
