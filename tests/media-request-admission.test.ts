import {it,expect,vi} from 'vitest';
import {mediaRequestBinding,createSupabaseMediaRequestAdmission} from '../src/lib/media-request-admission.js';
it('canonicalizes exact requests and hashes keys and content without storing raw secrets',()=>{
 expect(mediaRequestBinding('same',{b:2,a:1})).toEqual(mediaRequestBinding('same',{a:1,b:2}));expect(mediaRequestBinding('',{})).toBeUndefined();expect(mediaRequestBinding('bad key',{})).toBeUndefined();expect(mediaRequestBinding('a'.repeat(201),{})).toBeUndefined();expect(JSON.stringify(mediaRequestBinding('private-key',{text:'private text'}))).not.toMatch(/private/);
});
it('uses constrained RPC, refuses redirects and bounds untrusted response bodies',async()=>{
 const fetchImpl=vi.fn(async(_url: string | URL | Request,_init?:RequestInit)=>new Response('true'));const store=createSupabaseMediaRequestAdmission({url:'https://fixture.supabase.co',serviceRoleKey:'fixture-secret',fetchImpl});expect(await store.admit('owner','a'.repeat(64),'b'.repeat(64))).toBe(true);expect(fetchImpl.mock.calls[0][1]).toMatchObject({redirect:'error',method:'POST'});
 fetchImpl.mockResolvedValueOnce(new Response('x'.repeat(100)));await expect(store.admit('owner','a'.repeat(64),'b'.repeat(64))).rejects.toThrow('unavailable');
});
