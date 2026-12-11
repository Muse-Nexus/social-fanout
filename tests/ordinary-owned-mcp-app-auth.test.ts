import request from 'supertest';
import {expect,it,vi} from 'vitest';
import {createApp} from '../src/app.js';
import {createMemoryApiKeyStore} from '../src/lib/api-key-store.js';
import {createProviderRegistry} from '../src/providers/registry.js';
import {createTestAdapter} from './helpers.js';
import type {OrdinaryOwnedFeature} from '../src/lib/ordinary-owned-feature.js';
const owner='11111111-1111-4111-8111-111111111111',asset='22222222-2222-4222-8222-222222222222';
async function setup(){
 const keys=createMemoryApiKeyStore(),key=await keys.create('Synthetic',owner),stored=await keys.lookup(key.key);
 const get=vi.fn(async()=>({id:asset,status:'verified',mime:'image/jpeg',bytes:5}));
 const feature={enabled:true,get,browserConfiguration:{storageOrigin:'https://storage.example',bucket:'private-media'}} as unknown as OrdinaryOwnedFeature;
 let changedPath:string|undefined,changedMethod:string|undefined;const captures:any[]=[];
 const app=createApp({apiKeys:[],apiKeyStore:keys,adapter:createTestAdapter(),providerRegistry:createProviderRegistry({providers:[]}),ordinaryOwnedMedia:feature,dashboardUrl:'https://socialfanout.example',mcpTokenVerifier:{verifyAccessToken:async token=>{if(token!=='external')throw Error();return {userId:owner,clientId:'synthetic',apiKeyId:key.id,apiKeyFingerprint:stored!.keyFingerprint!,source:'openai',productSurface:'chatgpt',expiresAt:Math.floor(Date.now()/1000)+600,scopes:['openid']};}},mcpFetchImpl:async(url,init={})=>{const path=changedPath??new URL(String(url)).pathname,method=changedMethod??init.method??'GET';const response=await request(app)[method.toLowerCase() as 'get'|'post'|'delete'](path).set(Object.fromEntries(new Headers(init.headers)));captures.push({path,status:response.status});return Response.json(response.body,{status:response.status});}});
 const call=(name:string,args:Record<string,unknown>={})=>request(app).post('/mcp').set('Authorization','Bearer external').set('MCP-Protocol-Version','2025-03-26').set('Accept','application/json, text/event-stream').send({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
 return {get,call,captures,stored,key,mutate:(path:string,method:string)=>{changedPath=path;changedMethod=method;}};
}
it('hosted owned capability and verified-file preview use actual owner-bound internal grants',async()=>{const f=await setup();await f.call('fanout_owned_media_capability').expect(200);await f.call('fanout_publish_owned_media',{connectionId:owner,pageId:'123',assetId:asset,text:'hello',dryRun:true}).expect(200);expect(f.captures).toEqual([{path:'/v1/owned-media/config',status:200},{path:'/v1/owned-media/config',status:200},{path:'/v1/owned-media/'+asset,status:200}]);expect(f.get).toHaveBeenCalledWith({ownerId:owner,keyId:f.key.id,keyFingerprint:f.stored!.keyFingerprint},asset);});
it.each([['POST','/v1/owned-media'],['POST','/v1/owned-media/'+asset+'/finalize'],['DELETE','/v1/owned-media/'+asset],['GET','/v1/owned-media/config/'],['GET','/v1/owned-media/not-an-asset']])('does not grant hosted storage mutation or malformed path %s %s',async(method,path)=>{const f=await setup();f.mutate(path,method);await f.call('fanout_owned_media_capability').expect(200);expect(f.captures[0].status).toBe(401);expect(f.get).not.toHaveBeenCalled();});
