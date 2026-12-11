import {readFileSync} from 'node:fs';
import {describe,it,expect} from 'vitest';
const html=readFileSync(new URL('../src/dashboard/ui.html',import.meta.url),'utf8');
const fetchStart=html.indexOf('      async function dashboardFetch(');
const fetchSource=html.slice(fetchStart,html.indexOf('      // Share only concurrent GETs',fetchStart));
const methods=[
  ['loadInstagramComments','async function loadInstagramComments(options = {})','async function loadInstagramCommentsAccess()'],
  ['loadInstagramCommentsAccess','async function loadInstagramCommentsAccess()','function renderInstagramComment'],
  ['loadInstagramMessages','async function loadInstagramMessages(options = {})','async function loadInstagramMessagesAccess()'],
  ['loadInstagramMessagesAccess','async function loadInstagramMessagesAccess()','function instagramMessagesGrantStateForEvent'],
];
describe('expired-session Instagram Inbox reads',()=>{
  it.each(methods)('%s shows refresh status without navigating or resending on a confirmed 401',async(name,start,end)=>{
    const a=html.indexOf(start),method=html.slice(a,html.indexOf(end,a));
    const h=new Function(`
      const API='',activeKey='id:owned-musa';let instagramMessagesAccessHealth;
      const dashboardIdentityCurrent=()=>true;let dashboardIdentityHeld=false,dashboardSessionRecoveryStarted=false, recovery=0,requests=0;
      const nodes=new Map(); const document={getElementById(id){if(!nodes.has(id)) nodes.set(id,{innerHTML:''}); return nodes.get(id)}};
      const keyAuthHeaders=()=>({'x-api-key':activeKey});
      const messageFrom=(_data,fallback)=>fallback; const esc=value=>value;
      const fetch=()=>{throw new Error('raw fetch bypasses session recovery')};
      const nativeDashboardFetch=async()=>{requests++;return {status:401,ok:false,json:async()=>({error:'unauthorized'})}};
      const probeDashboardSession=async()=>false;
      const localStorage={getItem:()=> 'fixture-token'};
      const noteDashboardSessionExpired=token=>{if(token==='fixture-token')recovery++};
      const beginDashboardSessionRecovery=()=>{throw new Error('A background read must not navigate away from a draft')};
      ${name==='loadInstagramComments'?'async function loadInstagramCommentsAccess(){}':''}
      ${name==='loadInstagramMessages'?'async function loadInstagramMessagesAccess(){return {key:activeKey,connectionStates:new Map()}}':''}
      ${fetchSource}
      ${method}
      return {run:${name},state:()=>({recovery,requests,key:activeKey})};
    `)() as {run:()=>Promise<unknown>;state:()=>{recovery:number;requests:number;key:string}};
    await h.run();expect(h.state()).toEqual({recovery:1,requests:1,key:'id:owned-musa'});
  });
});
