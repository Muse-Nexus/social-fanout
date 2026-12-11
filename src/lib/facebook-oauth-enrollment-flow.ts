import {createHash} from 'node:crypto';
import type {OAuthCallbackResult} from '../providers/types.js';
export interface FacebookOAuthEnrollmentSession {
 request<T>(kind:string,ordinal:number,url:string|URL,init:RequestInit|undefined,validate:(raw:unknown)=>{value:T;evidence:Record<string,unknown>}):Promise<T>;
 attachIdentity():Promise<void>;
 commit(credentials:Record<string,unknown>,handle:string):Promise<{connectionId:string}>;
 fail():Promise<void>;
}
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const obj=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=='object'||Array.isArray(v))throw Error('facebook_oauth_invalid_response');return v as Record<string,unknown>;};
const text=(v:unknown,max=4096):string=>{if(typeof v!=='string'||!v||v.length>max||/[\x00-\x1f\x7f]/u.test(v))throw Error('facebook_oauth_invalid_response');return v;};
const id=(v:unknown)=>{const s=text(v,100);if(!/^\d+$/u.test(s))throw Error('facebook_oauth_invalid_identity');return s;};
const canonical=(v:unknown):string[]=>{if(!Array.isArray(v)||v.length>200)throw Error('facebook_oauth_invalid_scopes');const a=v.map(x=>{const s=text(x,100);if(!/^[a-z][a-z0-9_]*$/u.test(s))throw Error('facebook_oauth_invalid_scope');return s;});if(new Set(a).size!==a.length)throw Error('facebook_oauth_duplicate_scope');return a.sort();};
export async function runFacebookOAuthEnrollment(input:{session:FacebookOAuthEnrollmentSession;code:string;providerId:string;appId:string;appSecret:string;redirectUri:string;graphApiVersion?:string;lane:'publishing'|'comments'|'messages';scopes:readonly string[];subscribedFields:readonly string[];now?:()=>number}):Promise<OAuthCallbackResult>{
 const {session}=input;let ordinal=0;
 const now=()=>{const n=(input.now??Date.now)();if(!Number.isSafeInteger(n)||n<0)throw Error('facebook_oauth_invalid_clock');return n;};
 const version=input.graphApiVersion??'v21.0';if(!/^v\d{1,2}\.\d{1,2}$/.test(version))throw Error('facebook_oauth_invalid_version');
 const base=`https://graph.facebook.com/${version}`;
 const url=(path:string,params:Record<string,string>)=>{const u=new URL(`${base}/${path}`);for(const [k,v]of Object.entries(params))u.searchParams.set(k,v);return u.href;};
 const read=<T>(kind:string,path:string,params:Record<string,string>,validate:(raw:unknown)=>{value:T;evidence:Record<string,unknown>},init:RequestInit={method:'GET'})=>{if(++ordinal>128)throw Error('facebook_oauth_child_limit');return session.request(kind,ordinal,url(path,params),init,validate);};
 const expiry=(seconds:unknown)=>{if(!Number.isSafeInteger(seconds)||Number(seconds)<=0||Number(seconds)>366*86400)throw Error('facebook_oauth_invalid_expiry');const stamp=now()+Number(seconds)*1000;if(!Number.isSafeInteger(stamp))throw Error('facebook_oauth_invalid_expiry');return new Date(stamp).toISOString();};
 const exchange=(raw:unknown,source?:string)=>{const r=obj(raw);if('error'in r)throw Error('facebook_oauth_provider_rejection');const token=text(r.access_token),expiresAt=expiry(r.expires_in),refreshedAt=now();return {value:{token,expiresAt,refreshedAt},evidence:{tokenDigest:digest(token),expiresAt,refreshedAt,...(source?{sourceTokenDigest:digest(source)}:{})}};};
 const inspect=async(kind:string,token:string,expectedSubject?:string)=>read(kind,'debug_token',{input_token:token,access_token:`${input.appId}|${input.appSecret}`},raw=>{const r=obj(raw);if('error'in r)throw Error('facebook_oauth_provider_rejection');const d=obj(r.data),subject=id(d.user_id);if(d.app_id!==input.appId||d.is_valid!==true||(expectedSubject&&subject!==expectedSubject))throw Error('facebook_oauth_identity_mismatch');const ms=Number(d.expires_at)*1000;if(!Number.isSafeInteger(d.expires_at)||!Number.isSafeInteger(ms)||ms<=now()||ms>now()+366*86400000)throw Error('facebook_oauth_invalid_expiry');const expiresAt=new Date(ms).toISOString(),scopes=canonical(d.scopes);return {value:{subject,expiresAt,scopes},evidence:{appId:input.appId,subjectId:subject,isValid:true,tokenDigest:digest(token),expiresAt,scopes}};});
 const pagination=(raw:Record<string,unknown>,path:string,token:string):string|undefined=>{if(raw.paging===undefined)return undefined;const p=obj(raw.paging);if(p.next===undefined)return undefined;const next=new URL(text(p.next,12000));if(next.origin!=='https://graph.facebook.com'||next.pathname!==`/${version}/${path}`||next.username||next.password||next.hash||(next.searchParams.has('access_token')&&next.searchParams.get('access_token')!==token))throw Error('facebook_oauth_invalid_pagination');const after=next.searchParams.get('after');if(!after||after.length>2000)throw Error('facebook_oauth_invalid_pagination');return after;};
 try{
  id(input.appId);text(input.code);text(input.appSecret);if(input.providerId!==(input.lane==='publishing'?'meta':`facebook_${input.lane}`))throw Error('facebook_oauth_lane_mismatch');
  const short=await read('code_exchange','oauth/access_token',{client_id:input.appId,client_secret:input.appSecret,redirect_uri:input.redirectUri,code:input.code},raw=>exchange(raw));
  const identity=await inspect('inspect_short',short.token);
  const user=await read('identity','me',{fields:'id,name',access_token:short.token},raw=>{const r=obj(raw),subject=id(r.id);if(subject!==identity.subject||'error'in r)throw Error('facebook_oauth_identity_mismatch');const name=r.name===undefined?undefined:text(r.name,255);return {value:{id:subject,name},evidence:{subjectId:subject,tokenDigest:digest(short.token)}};});
  await session.attachIdentity();
  const long=await read('long_exchange','oauth/access_token',{grant_type:'fb_exchange_token',client_id:input.appId,client_secret:input.appSecret,fb_exchange_token:short.token},raw=>exchange(raw,short.token));
  const verified=await inspect('inspect_long',long.token,user.id);
  const granted=new Set<string>();let after:string|undefined;const seen=new Set<string>();
  for(let page=0;;page++){
   if(page>=20)throw Error('facebook_oauth_pagination_limit');
   const part:{scopes:string[];next:string|undefined}=await read('permissions_page','me/permissions',{access_token:long.token,...(after?{after}:{})},raw=>{const r=obj(raw);if('error'in r||!Array.isArray(r.data)||r.data.length>200)throw Error('facebook_oauth_invalid_permissions');const scopes:string[]=[];for(const item of r.data){const row=obj(item),scope=canonical([row.permission])[0];if(!['granted','declined','expired'].includes(String(row.status)))throw Error('facebook_oauth_invalid_permissions');if(row.status==='granted')scopes.push(scope);}const normalized=canonical(scopes),next=pagination(r,'me/permissions',long.token);return {value:{scopes:normalized,next},evidence:{tokenDigest:digest(long.token),scopes:normalized,pageComplete:next===undefined}};});
   for(const scope of part.scopes){if(granted.has(scope))throw Error('facebook_oauth_duplicate_scope');granted.add(scope);}after=part.next;if(!after)break;if(seen.has(after))throw Error('facebook_oauth_pagination_cycle');seen.add(after);
  }
  const scopes=[...granted].sort();if(input.scopes.some(s=>!granted.has(s))||JSON.stringify(scopes)!==JSON.stringify(verified.scopes))throw Error('facebook_oauth_missing_permissions');
  const pages:Array<{id:string;name:string;accessToken:string}>=[];after=undefined;seen.clear();const pageIds=new Set<string>();
  for(let page=0;;page++){
   if(page>=20)throw Error('facebook_oauth_pagination_limit');
   const part:{pages:Array<{id:string;name:string;accessToken:string}>;next:string|undefined}=await read('accounts_page','me/accounts',{fields:'id,name,access_token',access_token:long.token,...(after?{after}:{})},raw=>{const r=obj(raw);if('error'in r||!Array.isArray(r.data)||r.data.length>60)throw Error('facebook_oauth_invalid_pages');const found=r.data.map(item=>{const p=obj(item);return {id:id(p.id),name:text(p.name,512),accessToken:text(p.access_token)};});if(new Set(found.map(p=>p.id)).size!==found.length)throw Error('facebook_oauth_duplicate_page');const next=pagination(r,'me/accounts',long.token);return {value:{pages:found,next},evidence:{tokenDigest:digest(long.token),pageIds:found.map(p=>p.id).sort(),pageCredentials:found.map(p=>({pageId:p.id,tokenDigest:digest(p.accessToken),nameDigest:digest(p.name)})),pageComplete:next===undefined}};});
   for(const p of part.pages){if(pageIds.has(p.id)||pages.length>=60)throw Error('facebook_oauth_duplicate_or_excess_pages');pageIds.add(p.id);pages.push(p);}after=part.next;if(!after)break;if(seen.has(after))throw Error('facebook_oauth_pagination_cycle');seen.add(after);
  }
  if(!pages.length&&input.lane==='publishing'){
   const targets=await read('granular_targets','debug_token',{input_token:long.token,access_token:`${input.appId}|${input.appSecret}`},raw=>{
    const r=obj(raw),d=obj(r.data);if('error'in r||d.app_id!==input.appId||d.is_valid!==true||id(d.user_id)!==user.id||JSON.stringify(canonical(d.scopes))!==JSON.stringify(scopes)||!Number.isSafeInteger(d.expires_at)||Number(d.expires_at)*1000<=now()||!Number.isSafeInteger(Number(d.expires_at)*1000)||Number(d.expires_at)*1000>now()+366*86400000)throw Error('facebook_oauth_invalid_granular_proof');
    if(!Array.isArray(d.granular_scopes)||d.granular_scopes.length>200)throw Error('facebook_oauth_invalid_granular_proof');
    const rows:Array<{scope:string;targetIds:string[]}>=[];const seenScopes=new Set<string>();
    for(const item of d.granular_scopes){const g=obj(item),scope=canonical([g.scope])[0];if(!input.scopes.includes(scope))continue;if(seenScopes.has(scope)||!Array.isArray(g.target_ids)||g.target_ids.length>60)throw Error('facebook_oauth_invalid_granular_proof');seenScopes.add(scope);const targetIds=g.target_ids.map(id).sort();if(new Set(targetIds).size!==targetIds.length)throw Error('facebook_oauth_invalid_granular_proof');rows.push({scope,targetIds});}
    rows.sort((a,b)=>a.scope.localeCompare(b.scope));if(rows.length!==input.scopes.length||input.scopes.some(scope=>!rows.some(row=>row.scope===scope&&row.targetIds.length>0)))throw Error('facebook_oauth_incomplete_granular_targets');const ids=rows[0].targetIds.filter(target=>rows.every(row=>row.targetIds.includes(target)));if(!ids.length||ids.length>60)throw Error('facebook_oauth_no_granular_targets');
    return {value:ids,evidence:{appId:input.appId,subjectId:user.id,isValid:true,tokenDigest:digest(long.token),expiresAt:new Date(Number(d.expires_at)*1000).toISOString(),scopes,granularTargets:rows}};
   });
   for(const target of targets){const p=await read('granular_page',target,{fields:'id,name,access_token',access_token:long.token},raw=>{const r=obj(raw);if('error'in r||id(r.id)!==target)throw Error('facebook_oauth_granular_target_mismatch');const page={id:target,name:text(r.name,512),accessToken:text(r.access_token)};return {value:page,evidence:{tokenDigest:digest(long.token),pageId:target,pageCredentials:[{pageId:target,tokenDigest:digest(page.accessToken),nameDigest:digest(page.name)}]}};});pageIds.add(p.id);pages.push(p);}
  }
  if(!pages.length)throw Error('facebook_oauth_no_pages');
  for(const p of input.lane==='publishing'?[]:pages){const fields=[...input.subscribedFields].sort();const body=new URLSearchParams({subscribed_fields:fields.join(','),access_token:p.accessToken}).toString();await read('subscription',`${p.id}/subscribed_apps`,{},raw=>{const r=obj(raw);if(r.success!==true||'error'in r)throw Error('facebook_oauth_subscription_unknown');return {value:true,evidence:{pageId:p.id,tokenDigest:digest(p.accessToken),fields,success:true}};},{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body});}
  const expiresAt=new Date(Math.min(Date.parse(long.expiresAt),Date.parse(verified.expiresAt))).toISOString();
  const credentials=input.lane==='publishing'?{userId:user.id,accessToken:long.token,tokenType:'long_lived',expiresAt,expiresIn:Math.floor((Date.parse(expiresAt)-long.refreshedAt)/1000),refreshedAt:long.refreshedAt,scopes,useCase:'publishing',defaultPageId:pages[0].id,pages}:{userId:user.id,userAccessToken:long.token,expiresAt,refreshedAt:long.refreshedAt,scopes,useCase:input.lane,grantState:'active',pages};
  const committed=await session.commit(credentials,user.name??user.id);
  return {ok:true,provider:input.providerId,user:{id:user.id,...(user.name?{name:user.name}:{})},accounts:pages.map(p=>({id:p.id,name:p.name})),connection:{id:committed.connectionId}};
 }catch{await session.fail().catch(()=>undefined);throw Error('facebook_oauth_enrollment_unconfirmed');}
}
