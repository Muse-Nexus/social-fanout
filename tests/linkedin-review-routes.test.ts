import request from 'supertest';
import {describe,it,expect,vi} from 'vitest';
import {createOAuthContractApp,OAUTH_FIXTURE_OWNER} from './oauth-contract-fixture.js';
import {createTestAdapter} from './helpers.js';
import {createLinkedInProvider} from '../src/providers/linkedin.js';
import {createMemoryConnectionsStore} from '../src/lib/connections-store.js';
import {fingerprintApiKey} from '../src/lib/api-key-store.js';
import {createSupabaseOAuthTransactionStore} from '../src/lib/oauth-transaction-store.js';
async function setup(){
 const store=createMemoryConnectionsStore();const fp=fingerprintApiKey('test-key');
 const connection=await store.create({apiKeyId:fp,provider:'linkedin-pages',handle:'Owned',credentials:{}});
 store.captureLinkedInReview=vi.fn(async(id,key,owner,fingerprint)=>id===connection.id && owner===OAUTH_FIXTURE_OWNER && fingerprint===fp ? {connectionId:id,connectionVersion:connection.updatedAt,organizationId:'123',apiKeyRecordId:key,ownerUserId:owner,existingScopes:['rw_organization_admin','w_organization_social']}:undefined);
 store.completeLinkedInReview=vi.fn(async()=>connection);
 const reads=vi.spyOn(store,'getCredentials');
 const provider=createLinkedInProvider({id:'linkedin-pages',clientId:'synthetic',clientSecret:'synthetic',redirectUri:'https://example.invalid/callback',connectionsStore:store});
 const start=vi.spyOn(provider,'startOAuth');
 const app=createOAuthContractApp({apiKeys:['test-key'],adapter:createTestAdapter(),connectionsStore:store,providerRegistry:{list:()=>[provider.descriptor],get:(id)=>id==='linkedin-pages'?provider:undefined,resolve:()=>provider},oauthStateSecret:'synthetic-secret'});
 return {app,store,connection,start,reads};
}
describe('selected LinkedIn review route boundary',()=>{
 it('captures one safe authoritative snapshot and never fetches credentials separately',async()=>{
 const h=await setup();const r=await request(h.app).get('/v1/connections/linkedin-pages/start').query({useCase:'engagement-review',replaceConnectionId:h.connection.id}).set('x-api-key','test-key').expect(200);
 expect(h.store.captureLinkedInReview).toHaveBeenCalledTimes(1);expect(h.reads).not.toHaveBeenCalled();expect(h.start.mock.calls[0][0].linkedInReview?.connectionId).toBe(h.connection.id);
 expect(JSON.stringify(r.body)).not.toContain('organizationId');expect(r.body.state).toMatch(/^sfoauth_/);
 });
 it('rejects absent target before requesting consent',async()=>{
 const h=await setup();await request(h.app).get('/v1/connections/linkedin-pages/start?useCase=engagement-review').set('x-api-key','test-key').expect(400);expect(h.start).not.toHaveBeenCalled();
 });
 it('fails closed if active owner snapshot disappears',async()=>{
 const h=await setup();vi.mocked(h.store.captureLinkedInReview!).mockResolvedValue(undefined);
 await request(h.app).get('/v1/connections/linkedin-pages/start').query({useCase:'engagement-review',replaceConnectionId:h.connection.id}).set('x-api-key','test-key').expect(409);expect(h.start).not.toHaveBeenCalled();
 });
 it('rejects private storage binding that disagrees with transaction owner/key/target',async()=>{
 const binding={connectionId:'00000000-0000-0000-0000-000000000001',ownerUserId:OAUTH_FIXTURE_OWNER,apiKeyRecordId:'key_a',connectionVersion:'2026-11-01T00:00:00Z',organizationId:'123',existingScopes:['rw_organization_admin','w_organization_social']};
 const transaction={provider:'linkedin-pages',useCase:'engagement-review',nonce:'b'.repeat(32),issuedAt:'2026-11-01T00:00:00Z',authorizationUrl:'https://example.invalid',apiKeyFingerprint:'a'.repeat(64),ownerUserId:OAUTH_FIXTURE_OWNER,apiKeyRecordId:'other-key',replaceConnectionId:binding.connectionId,linkedInReview:binding};
 const store=createSupabaseOAuthTransactionStore({url:'https://database.invalid',serviceRoleKey:'synthetic',fetchImpl:vi.fn(async()=>new Response(JSON.stringify(transaction)))});
 await expect(store.consume('sfoauth_'+'a'.repeat(43),'linkedin-pages','b'.repeat(64))).rejects.toThrow('response is invalid');
 });
});
