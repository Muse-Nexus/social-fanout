import {it,expect,vi} from 'vitest';
import {createBlueskyProvider} from '../src/providers/bluesky.js';
import {publishFrozenOwnedMedia} from '../src/lib/media-publishing-feature.js';
const credentials={identifier:'frozen.invalid',appPassword:'synthetic-app-password'};
const request={provider:'bluesky' as const,platform:'bluesky' as const,accountId:'connection',connectionId:'connection',text:'Synthetic test',mediaUrls:['https://art.invalid/image.png'],reviewedTarget:{kind:'account',id:'did:plc:browser-forgery'}};
function fixture(changed=false){let sessions=0;const resolveCredentials=vi.fn(async()=>({identifier:'new-owner.invalid',appPassword:'must-not-read'}));const fetchImpl=vi.fn<typeof fetch>(async(url,init)=>{
 const path=String(url);if(path.endsWith('createSession')){sessions++;expect(JSON.parse(String(init?.body))).toEqual({identifier:credentials.identifier,password:credentials.appPassword});const did=changed&&sessions>1?'did:plc:changed':'did:plc:frozen';return Response.json({did,accessJwt:'synthetic-jwt',didDoc:{id:did,service:[{id:`${did}#atproto_pds`,type:'AtprotoPersonalDataServer',serviceEndpoint:'https://pds.example.com'}]}});}
 if(path==='https://art.invalid/image.png')return new Response(new Uint8Array([137,80,78,71,13,10,26,10]),{headers:{'content-type':'image/png'}});
 if(path.endsWith('uploadBlob'))return Response.json({blob:{$type:'blob',ref:{$link:'synthetic'}}});
 if(path.endsWith('createRecord')){expect(JSON.parse(String(init?.body)).repo).toBe('did:plc:frozen');return Response.json({uri:'at://did:plc:frozen/app.bsky.feed.post/synthetic'});}
 throw Error('Unexpected synthetic transport '+path);
 });return {resolveCredentials,fetchImpl,provider:createBlueskyProvider({resolveCredentials,fetchImpl})};}
it('real frozen Bluesky adapter derives DID, uploads image and creates once without mutable resolver',async()=>{
 const f=fixture();expect((await publishFrozenOwnedMedia(f.provider,request,credentials)).status).toBe('published');expect(f.resolveCredentials).not.toHaveBeenCalled();expect(f.fetchImpl.mock.calls.filter(([url])=>String(url).endsWith('createRecord'))).toHaveLength(1);expect(f.fetchImpl.mock.calls.filter(([url])=>String(url).endsWith('uploadBlob'))).toHaveLength(1);
});
it('real adapter rejects a changed native DID before any media upload or post',async()=>{
 const f=fixture(true);await expect(publishFrozenOwnedMedia(f.provider,request,credentials)).rejects.toThrow('author changed');expect(f.resolveCredentials).not.toHaveBeenCalled();expect(f.fetchImpl.mock.calls.filter(([url])=>/uploadBlob|createRecord/.test(String(url)))).toHaveLength(0);
});
