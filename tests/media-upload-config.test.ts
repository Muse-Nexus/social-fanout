import express from 'express';
import request from 'supertest';
import {it,expect} from 'vitest';
import {createMediaAssetsRouter,type MediaAssetsOptions} from '../src/routes/media-assets.js';
const options:MediaAssetsOptions={enabled:true,store:{durable:true} as MediaAssetsOptions['store'],storage:{} as MediaAssetsOptions['storage'],allowedOwnerKeyIds:new Set(['allowed']),capacity:{ownerBytes:52428800,globalBytes:104857600,pendingPerOwner:1},browserConfiguration:{storageOrigin:'https://fixture.supabase.co',bucket:'private-pilot'}};
function app(config:MediaAssetsOptions){const a=express();a.use((req,_res,next)=>{req.apiKeyRecordId=req.header('test-owner');next();});a.use(createMediaAssetsRouter(config));return a;}
it('config is durable-owner authenticated, default-off and allowlisted',async()=>{
 await request(app(options)).get('/v1/media-assets/config').expect(401);
 expect((await request(app({})).get('/v1/media-assets/config').set('test-owner','allowed')).body).toEqual({ok:true,available:false});
 const foreign=await request(app(options)).get('/v1/media-assets/config').set('test-owner','foreign');expect(foreign.body).toEqual({ok:true,available:false});expect(foreign.headers['cache-control']).toBe('no-store');
 await request(app(options)).post('/v1/media-assets').set('test-owner','foreign').expect(403);
});
it('config exposes only public limits when actual capacity configuration is valid',async()=>{
 const r=await request(app(options)).get('/v1/media-assets/config').set('test-owner','allowed');expect(r.body.available).toBe(true);expect(r.body.destinations.find((v:any)=>v.provider==='bluesky').imageMaxBytes).toBe(1000000);expect(Object.keys(r.body).sort()).toEqual(['available','bucket','destinations','ok','storageOrigin']);
 for(const invalid of [NaN,0,1])expect((await request(app({...options,capacity:{...options.capacity!,ownerBytes:invalid}})).get('/v1/media-assets/config').set('test-owner','allowed')).body.available).toBe(false);
});
