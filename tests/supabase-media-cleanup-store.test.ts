import {describe,it,expect,vi} from 'vitest';
import {createSupabaseMediaCleanupStore} from '../src/lib/supabase-media-cleanup-store.js';
const id='81000000-0000-4000-8000-000000000001',nonce='81000000-0000-4000-8000-000000000002';
const asset={id,ownerKeyId:'key',objectPath:`assets/${id}.jpg`,mime:'image/jpeg',bytes:12,status:'canceled',authorizationExpiresAt:1,reservedBytes:52428800};
const claim={protocolVersion:2,asset,customerOwnerId:'owner',keyFingerprint:'a'.repeat(64),bucket:'private-media',objectPath:asset.objectPath,cleanupClaim:nonce,expiresAt:100};
function store(value:unknown){const fetchImpl=vi.fn(async(_i:RequestInfo|URL,_init?:RequestInit)=>new Response(JSON.stringify(value)));return{fetchImpl,api:createSupabaseMediaCleanupStore({url:'https://storage.example',serviceRoleKey:'synthetic',fetchImpl})};}
describe('fixed cleanup RPC projection',()=>{
 it('projects claim without arbitrary fields and calls exact scoped RPC',async()=>{const h=store({...claim,credentials:{secret:'not projected'}});expect(await h.api.claim('key',id,nonce)).toEqual(claim);expect(h.fetchImpl.mock.calls[0][0]).toBe('https://storage.example/rest/v1/rpc/claim_media_cleanup');expect(JSON.parse(String(h.fetchImpl.mock.calls[0][1]?.body))).toEqual({p_owner:'key',p_id:id,p_claim:nonce});});
 it.each([{...claim,customerOwnerId:''},{...claim,keyFingerprint:'bad'},{...claim,asset:{...asset,ownerKeyId:'foreign'}},{...claim,objectPath:'other'},{...claim,cleanupClaim:id}])('rejects malformed or foreign claim',async(value)=>{await expect(store(value).api.claim('key',id,nonce)).rejects.toThrow();});
 it('does not accept legacy boolean cleanup completion',async()=>{await expect(store(true).api.finish('key',id,nonce,{protocolVersion:2,outcome:'unknown'})).rejects.toThrow('Invalid cleanup settlement');});
 it('rejects duplicate/reversed/disconnected cursor pages',async()=>{for(const value of [{items:[{ownerKeyId:'key',assetId:id},{ownerKeyId:'key',assetId:id}],nextCursor:id},{items:[{ownerKeyId:'key',assetId:id}],nextCursor:nonce}])await expect(store(value).api.due(null,10)).rejects.toThrow();});
 it('begin must return typed finite admission, not true',async()=>{await expect(store(true).api.begin('key',id,nonce)).rejects.toThrow();expect(await store({allowed:true,expiresAt:100}).api.begin('key',id,nonce)).toEqual({allowed:true,expiresAt:100});});
});
