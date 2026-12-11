import {describe,it,expect,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {createOwnedV2Content,OwnedContentExpired} from '../src/lib/ordinary-owned-v2-storage.js';
import {createOrdinaryOwnedV2Feature} from '../src/lib/ordinary-owned-v2-feature.js';
import type {MediaAsset} from '../src/lib/media-asset-store.js';
const id='11111111-1111-4111-8111-111111111111',who={ownerId:id,keyId:'key',keyFingerprint:'a'.repeat(64)};
const asset={id,ownerKeyId:'key',objectPath:`assets/${id}.jpg`,mime:'image/jpeg',bytes:2,status:'verified',authorizationExpiresAt:Date.now()+100000,reservedBytes:52428800} as MediaAsset;
const content=(response:()=>Response)=>createOwnedV2Content({url:'https://project.supabase.co',bucket:'private-media',serviceRoleKey:'synthetic',fetchImpl:vi.fn<typeof fetch>().mockImplementation(async()=>response())});
describe('owned retained preview absence versus transient failure',()=>{
 it('origin404 means original content expired, not a broken preview',async()=>{await expect(content(()=>new Response(null,{status:404})).read(asset,Date.now()+30000)).rejects.toBeInstanceOf(OwnedContentExpired);});
 it('origin503 remains transient unavailable',async()=>{await expect(content(()=>new Response(null,{status:503})).read(asset,Date.now()+30000)).rejects.not.toBeInstanceOf(OwnedContentExpired);});
 it('changed MIME or declared length expires original content',async()=>{for(const headers of [{'content-type':'application/octet-stream','content-length':'2'},{'content-type':'image/jpeg','content-length':'1'}])await expect(content(()=>new Response(new Uint8Array([1,2]),{headers})).read(asset,Date.now()+30000)).rejects.toBeInstanceOf(OwnedContentExpired);});
 it('changed original digest produces expired and serves no bytes',async()=>{const feature=createOrdinaryOwnedV2Feature({enabled:true,store:{durable:true,async call(){return {status:'available',asset,expiresAt:Date.now()+30000,sha256:createHash('sha256').update(new Uint8Array([1,2])).digest('hex')};}},uploads:{issue:vi.fn()},reads:{sign:vi.fn(),validate:()=>false},resolver:{inventory:async()=>[],resolve:async()=>[]},send:vi.fn(),content:{inspect:vi.fn(),read:async()=>new Uint8Array([2,3])}});expect(await feature.preview(who,id)).toEqual({status:'expired'});});
 it('foreign identity never fetches origin bytes',async()=>{const read=vi.fn();const feature=createOrdinaryOwnedV2Feature({enabled:true,store:{durable:true,async call(){return {status:'absent'};}},uploads:{issue:vi.fn()},reads:{sign:vi.fn(),validate:()=>false},resolver:{inventory:async()=>[],resolve:async()=>[]},send:vi.fn(),content:{inspect:vi.fn(),read}});expect(await feature.preview(who,id)).toEqual({status:'absent'});expect(read).not.toHaveBeenCalled();});
});
