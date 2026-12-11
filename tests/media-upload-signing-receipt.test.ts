import express from 'express';
import supertest from 'supertest';
import {describe,it,expect,vi} from 'vitest';
import {createMediaAssetsRouter,type MediaUploadStorage} from '../src/routes/media-assets.js';
import type {MediaAsset,MediaAssetStore} from '../src/lib/media-asset-store.js';
import {createSupabaseMediaUploadStorage} from '../src/lib/supabase-media-upload-storage.js';
function setup(lose:'none'|'signer'|'settlement'='none'){
 let asset:MediaAsset|undefined;let state='pending';const events:string[]=[];
 const store:MediaAssetStore={durable:true,reserve:vi.fn(async a=>{asset=a;events.push('reserve-pending');return true;}),getOwned:async()=>asset,claimVerification:async()=>undefined,finishVerification:async()=>undefined,cancel:async()=>{events.push('cancel');return asset;},recordUploadSign:vi.fn(async(_o,_id,evidence)=>{events.push('record-'+evidence.outcome);if(evidence.outcome==='unknown'){if(state==='issued')return{state:'conflict' as const};state='unknown';return{state:'unknown' as const};}state='issued';if(lose==='settlement')throw Error('synthetic lost settlement response');return{state:'issued' as const,expiresAt:evidence.expiresAt};})};
 const storage:MediaUploadStorage={issue:vi.fn(async()=>{events.push('sign');if(lose==='signer')throw Error('synthetic lost signer response');return{url:'https://storage.example/signed',token:'synthetic',authorizationExpiresAt:10000};}),inspect:async()=>{throw Error('not used');}};
 const app=express();app.use(express.json());app.use((req,_res,next)=>{req.apiKeyRecordId='key';next();});app.use(createMediaAssetsRouter({enabled:true,store,storage,requireUploadSignReceipt:true,browserConfiguration:{storageOrigin:'https://storage.example',bucket:'private-media'},capacity:{ownerBytes:52428800,globalBytes:52428800,pendingPerOwner:1},now:()=>1000}));return{app,store,storage,events,state:()=>state};
}
describe('upload signing durable receipt before authorization disclosure',()=>{
 it('persists exact known expiry before returning authorization',async()=>{const h=setup();const r=await supertest(h.app).post('/v1/media-assets').send({mime:'image/jpeg',bytes:20}).expect(201);expect(h.events).toEqual(['reserve-pending','sign','record-issued']);expect(h.store.recordUploadSign).toHaveBeenCalledWith('key',r.body.asset.id,{outcome:'issued',assetId:r.body.asset.id,bucket:'private-media',objectPath:`assets/${r.body.asset.id}.jpg`,expiresAt:10000});});
 it.each(['signer','settlement'] as const)('lost %s response never exposes or retries authorization',async(lose)=>{const h=setup(lose);const r=await supertest(h.app).post('/v1/media-assets').send({mime:'image/jpeg',bytes:20}).expect(503);expect(r.body.upload).toBeUndefined();expect(h.storage.issue).toHaveBeenCalledOnce();expect(h.events).toContain('record-unknown');expect(h.state()).toBe(lose==='signer'?'unknown':'issued');});
});
describe('guarded provider-origin upload claims',()=>{
 const id='81000000-0000-4000-8000-000000000001',path=`assets/${id}.jpg`,bucket='private-media';
 const asset:MediaAsset={id,ownerKeyId:'key',objectPath:path,mime:'image/jpeg',bytes:20,status:'reserved',reservedBytes:52428800,authorizationExpiresAt:7261000};
 it.each([{url:`${bucket}/${path}`,upsert:false,scope:'upload'}, {url:'foreign/path',upsert:false,scope:'upload'},{url:`${bucket}/${path}`,upsert:true,scope:'upload'},{url:`${bucket}/${path}`,upsert:false,scope:'download'}])('validates URL and action claims from authenticated provider response',async claims=>{
  const token='synthetic.'+Buffer.from(JSON.stringify({...claims,exp:7200})).toString('base64url')+'.synthetic';let calls=0;
  const storage=createSupabaseMediaUploadStorage({enabled:true,requireBoundTokenClaims:true,url:'https://storage.example',bucket,serviceRoleKey:'synthetic',now:()=>1000,fetchImpl:async()=>new Response(JSON.stringify(++calls===1?{id:bucket,public:false,file_size_limit:52428800,allowed_mime_types:['image/jpeg','image/png','video/mp4']}:{url:`/object/upload/sign/${bucket}/${path}?token=${token}`}))});
  if(claims.url===`${bucket}/${path}`&&!claims.upsert&&claims.scope==='upload')expect(await storage.issue(asset)).toMatchObject({authorizationExpiresAt:7200000});else await expect(storage.issue(asset)).rejects.toThrow('Media upload authorization unavailable');
 });
});
