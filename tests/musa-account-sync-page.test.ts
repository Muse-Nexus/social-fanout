import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe,it,expect } from 'vitest';
const source=readFileSync('public/integrations/musa/accounts.html','utf8').match(/<script type="module">([\s\S]*?)<\/script>/)![1];
const clientId='11111111-1111-4111-8111-111111111111';
function fixture(blocked=false){
 const stored=new Map<string,string>(), redirects:string[]=[];
 async function load(code:number){
  const status={textContent:''};const button={disabled:true,addEventListener(){}};
  const nodes:Record<string,unknown>={status,approve:button,selected:{textContent:''},accounts:{replaceChildren(){}}};
  await runInNewContext('(async()=>{'+source+'})()',{
   URLSearchParams,encodeURIComponent,Error,
   location:{search:'?client_id='+clientId,replace:(url:string)=>redirects.push(url)},
   localStorage:{getItem:()=> 'synthetic-browser-session'},
   sessionStorage:{getItem:(key:string)=>{if(blocked)throw Error();return stored.get(key);},setItem:(key:string,value:string)=>stored.set(key,value),removeItem:(key:string)=>stored.delete(key)},
   document:{getElementById:(id:string)=>nodes[id]},
   fetch:async()=>({status:code,ok:code===200,json:async()=>({ok:true,grantId:'grant',attemptId:'attempt',selectedWorkspace:'Fictional workspace',connections:[]})}),
  });
  return {status,button};
 }
 return {load,redirects};
}
describe('actual account-sync page session recovery',()=>{
 it('bounds recovery for rejected or unavailable verification, then resets after success',async()=>{
  const f=fixture();await f.load(401);
  expect(f.redirects).toHaveLength(1);expect(f.redirects[0]).toBe('/login.html?next='+encodeURIComponent('/integrations/musa/accounts.html?client_id='+clientId));
  const refused=await f.load(401);expect(f.redirects).toHaveLength(1);expect(refused.status.textContent).toContain('session could not be verified');expect(refused.button.disabled).toBe(true);
  await f.load(200);await f.load(401);expect(f.redirects).toHaveLength(2);
 });
 it('does not auto-redirect when recovery storage is blocked or the server is unavailable',async()=>{
  const blocked=fixture(true);await blocked.load(401);expect(blocked.redirects).toHaveLength(0);
  const unavailable=fixture();await unavailable.load(503);expect(unavailable.redirects).toHaveLength(0);
 });
});
