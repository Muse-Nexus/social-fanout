import {describe,it,expect,vi} from 'vitest';
import {initializeOrdinaryOwnedMedia} from '../src/lib/ordinary-owned-startup.js';
import {createOrdinaryOwnedFacebookSender} from '../src/providers/ordinary-owned-facebook.js';
import type {OrdinaryOwnedSend} from '../src/lib/ordinary-owned-feature.js';
const options={url:'https://fixture.invalid',serviceRoleKey:'synthetic-secret',bucket:'synthetic-private',policyVersion:'ordinary-owned-v1',readLifetimeSeconds:300,graphApiVersion:'v24.0'};
describe('ordinary-owned isolated startup and captured transport',()=>{
 it('OFF does no RPC, storage or native I/O even with malformed dormant configuration',async()=>{
  const fetchImpl=vi.fn<typeof fetch>();expect(await initializeOrdinaryOwnedMedia({graphApiVersion:'invalid',url:'invalid',fetchImpl})).toEqual({});expect(fetchImpl).not.toHaveBeenCalled();
 });
 it('HOLD retains cleanup when all identifying controls have been erased',async()=>{
  const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({schemaVersion:1,available:false,bucket:null,readLifetimeSeconds:null,policyVersion:null}));
  const value=await initializeOrdinaryOwnedMedia({...options,mode:'hold',fetchImpl});expect(value.feature).toBeUndefined();expect(value.cleanup).toBeDefined();expect(fetchImpl).toHaveBeenCalledTimes(1);
 });
 it('mismatched policy cannot activate, but does not abandon cleanup',async()=>{
  const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({schemaVersion:1,available:true,bucket:'other',readLifetimeSeconds:300,policyVersion:options.policyVersion}));
  const value=await initializeOrdinaryOwnedMedia({...options,mode:'active',fetchImpl});expect(value.feature).toBeUndefined();expect(value.cleanup).toBeDefined();
 });
 it('active guarded mode cannot admit ordinary-owned sends',async()=>{
  const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({schemaVersion:1,available:true,bucket:options.bucket,readLifetimeSeconds:300,policyVersion:options.policyVersion}));
  expect((await initializeOrdinaryOwnedMedia({...options,mode:'active',guardedEnabled:true,fetchImpl})).feature).toBeUndefined();
 });
 const id='11111111-1111-4111-8111-111111111111',attemptId='22222222-2222-4222-8222-222222222222',connectionId='33333333-3333-4333-8333-333333333333';
 function context(video=false):OrdinaryOwnedSend{return {attempt:{id:attemptId,jobId:`oow1_${attemptId}`,assetId:id,status:'begun',mediaKind:video?'video':'image'},asset:{id,ownerKeyId:'key',objectPath:`assets/${id}.${video?'mp4':'jpg'}`,mime:video?'video/mp4':'image/jpeg',bytes:32,status:'verified',authorizationExpiresAt:Date.now()+10000,reservedBytes:52428800},request:{provider:'meta',platform:'facebook',accountId:connectionId,connectionId,pageId:'123',text:'Synthetic',mediaAssetIds:[id],mediaUrls:[]},credentials:{pageAccessToken:'synthetic-page-token'},expiresAt:Date.now()+60000,url:'https://storage.fixture.invalid/private?token=synthetic'};}
 it('image requires exact selected Page post_id, never invents one from photo id',async()=>{
  const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({id:'55',post_id:'123_456'}));const send=createOrdinaryOwnedFacebookSender({...options,fetchImpl});expect(await send(context())).toEqual({outcome:'published',nativeReceiptId:'123_456'});expect(fetchImpl).toHaveBeenCalledTimes(1);
  fetchImpl.mockImplementationOnce(async()=>Response.json({id:'55'}));await expect(send(context())).rejects.toThrow();expect(fetchImpl).toHaveBeenCalledTimes(2);
 });
 it('video remains typed acceptance after exactly one native call',async()=>{
  const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({id:'987'}));expect(await createOrdinaryOwnedFacebookSender({...options,fetchImpl})(context(true))).toEqual({outcome:'accepted',nativeReceiptId:'987'});expect(fetchImpl).toHaveBeenCalledTimes(1);expect(String(fetchImpl.mock.calls[0][0])).toMatch(/\/123\/videos$/u);
 });
 it('native timeout is unknown and never retried',async()=>{
  const fetchImpl=vi.fn<typeof fetch>(async()=>{throw Error('synthetic network uncertainty');});await expect(createOrdinaryOwnedFacebookSender({...options,fetchImpl})(context(true))).rejects.toThrow();expect(fetchImpl).toHaveBeenCalledTimes(1);
 });
 it('expired captured begin cannot reach native transport',async()=>{
  const fetchImpl=vi.fn<typeof fetch>();await expect(createOrdinaryOwnedFacebookSender({...options,fetchImpl})({...context(),expiresAt:Date.now()-1})).rejects.toThrow();expect(fetchImpl).not.toHaveBeenCalled();
 });
});
