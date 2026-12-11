import {createHash} from 'node:crypto';
export type FacebookSemanticAuthority={lineageId:string;consentId:string;semanticRevision:number;credentialRevision:number;keyRevision:number;lineageCredentialRevision:number;appId:string;subjectId:string;pageIds:string[];scopes:string[];lane:'comments'|'messages'};
export type FacebookRefreshChildKind='exchange'|'identity'|'permissions_page'|'accounts_page'|'debug_grant'|'page_detail';
export type FacebookRefreshChildBinding={kind:FacebookRefreshChildKind;ordinal:number;requestDigest:string};
export type FacebookRefreshSemanticEvidence=FacebookRefreshChildBinding&{appId:string;subjectId:string;responseDigest:string;scopes?:string[];pageIds?:string[];pageComplete?:boolean;expiresAt?:string;isValid?:boolean;tokenDigest?:string;refreshedAt?:number;pageCredentials?:Array<{pageId:string;tokenDigest:string;nameDigest:string}>};
export function canonicalSet(values:readonly string[]):string[]{return [...new Set(values)].sort();}
export function sameSemanticSet(a:readonly string[],b:readonly string[]):boolean{return JSON.stringify(canonicalSet(a))===JSON.stringify(canonicalSet(b));}
function string(v:unknown):v is string{return typeof v==='string'&&v.length>0&&v.length<=16384&&!/[\x00-\x1f\x7f]/u.test(v);}
function object(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw Error('facebook_refresh_semantic_invalid');return v as Record<string,unknown>;}
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
/** Server-only validator. It never trusts HTTP 200 or a caller-provided success Boolean. */
export function createFacebookRefreshSemanticValidator(authority:FacebookSemanticAuthority,sourceToken:string,now:()=>number){
 let ordinal=0,rotatedToken:string|undefined,exchangeSeen=false,identitySeen=false;
 const scopes=new Set<string>(),pages=new Set<string>();let permissionsComplete=false,accountsComplete=false;
 const pending=new Map<number,{binding:FacebookRefreshChildBinding;target?:string}>();
 return {
  bind(url:URL):FacebookRefreshChildBinding{
   const path=url.pathname.replace(/^\/v[0-9]+\.[0-9]+/u,'');let kind:FacebookRefreshChildKind;
   if(path==='/oauth/access_token'){
    if(exchangeSeen||url.searchParams.get('client_id')!==authority.appId||url.searchParams.get('fb_exchange_token')!==sourceToken||url.searchParams.get('grant_type')!=='fb_exchange_token')throw Error('facebook_refresh_semantic_request');
    exchangeSeen=true;kind='exchange';
   }else{
    if(!rotatedToken)throw Error('facebook_refresh_semantic_sequence');
    if(path==='/debug_token'){
     if(url.searchParams.get('input_token')!==rotatedToken||!url.searchParams.get('access_token')?.startsWith(authority.appId+'|'))throw Error('facebook_refresh_semantic_request');kind='debug_grant';
    }else{
     if(url.searchParams.get('access_token')!==rotatedToken)throw Error('facebook_refresh_semantic_request');
     if(path==='/me')kind='identity';else if(path==='/me/permissions')kind='permissions_page';else if(path==='/me/accounts')kind='accounts_page';else if(authority.pageIds.includes(decodeURIComponent(path.slice(1))))kind='page_detail';else throw Error('facebook_refresh_semantic_request');
    }
   }
   const value={kind,ordinal:++ordinal,requestDigest:digest(url.href)};pending.set(value.ordinal,{binding:{...value},...(kind==='page_detail'?{target:decodeURIComponent(path.slice(1))}:{})});return value;
  },
  validate(binding:FacebookRefreshChildBinding,body:Uint8Array,status:number):FacebookRefreshSemanticEvidence{
   if(JSON.stringify(pending.get(binding.ordinal)?.binding)!==JSON.stringify(binding)||status<200||status>=300)throw Error('facebook_refresh_semantic_unknown');
   const payload=object(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body)));
   if('error' in payload)throw Error('facebook_refresh_semantic_unknown');
   const evidence:FacebookRefreshSemanticEvidence={...binding,appId:authority.appId,subjectId:authority.subjectId,responseDigest:digest(JSON.stringify(payload))};
   if(binding.kind==='exchange'){
    if(!string(payload.access_token)||typeof payload.expires_in!=='number'||!Number.isFinite(payload.expires_in)||payload.expires_in<=0||payload.expires_in>366*86400)throw Error('facebook_refresh_semantic_exchange');
    const expiry=now()+payload.expires_in*1000;if(!Number.isSafeInteger(expiry)||expiry<=now())throw Error('facebook_refresh_semantic_exchange');rotatedToken=payload.access_token;evidence.expiresAt=new Date(expiry).toISOString();evidence.tokenDigest=digest(payload.access_token);evidence.refreshedAt=now();
   }else if(binding.kind==='identity'){
    if(identitySeen||payload.id!==authority.subjectId)throw Error('facebook_refresh_semantic_identity');identitySeen=true;
   }else if(binding.kind==='permissions_page'||binding.kind==='accounts_page'){
    if(!Array.isArray(payload.data)||payload.data.length>5000)throw Error('facebook_refresh_semantic_page');
    const paging=payload.paging===undefined?undefined:object(payload.paging);const complete=paging?.next===undefined;
    if(!complete&&!string(paging?.next))throw Error('facebook_refresh_semantic_page');
    evidence.pageComplete=complete;
    if(binding.kind==='permissions_page'){
     if(permissionsComplete)throw Error('facebook_refresh_semantic_page');const found:string[]=[];
     for(const value of payload.data){const row=object(value);if(!string(row.permission)||!['granted','declined','expired'].includes(String(row.status)))throw Error('facebook_refresh_semantic_scope');if(row.status==='granted'){if(!authority.scopes.includes(row.permission))throw Error('facebook_refresh_semantic_scope_changed');found.push(row.permission);scopes.add(row.permission);}}
     permissionsComplete=complete;evidence.scopes=canonicalSet(found);
    }else{
     if(accountsComplete)throw Error('facebook_refresh_semantic_page');const found:string[]=[];evidence.pageCredentials=[];
     for(const value of payload.data){const row=object(value);if(!string(row.id)||!string(row.name)||!string(row.access_token))throw Error('facebook_refresh_semantic_page');if(authority.pageIds.includes(row.id)){if(pages.has(row.id))throw Error('facebook_refresh_duplicate_page');found.push(row.id);pages.add(row.id);evidence.pageCredentials.push({pageId:row.id,tokenDigest:digest(row.access_token),nameDigest:digest(row.name)});}}
     accountsComplete=complete;evidence.pageIds=canonicalSet(found);
    }
   }else if(binding.kind==='debug_grant'){
    const data=object(payload.data);if(data.app_id!==authority.appId||data.user_id!==authority.subjectId||data.is_valid!==true)throw Error('facebook_refresh_semantic_debug');evidence.isValid=true;
   }else{
    if(!string(payload.id)||payload.id!==pending.get(binding.ordinal)?.target||!authority.pageIds.includes(payload.id)||!string(payload.name)||!string(payload.access_token))throw Error('facebook_refresh_semantic_page');if(pages.has(payload.id))throw Error('facebook_refresh_duplicate_page');pages.add(payload.id);evidence.pageCredentials=[{pageId:payload.id,tokenDigest:digest(payload.access_token),nameDigest:digest(payload.name)}];evidence.pageIds=[payload.id];evidence.pageComplete=true;
   }
   pending.delete(binding.ordinal);return evidence;
  },
  assertComplete(){if(pending.size||!exchangeSeen||!identitySeen||!permissionsComplete||!accountsComplete||!sameSemanticSet([...scopes],authority.scopes)||!sameSemanticSet([...pages],authority.pageIds))throw Error('facebook_refresh_semantic_incomplete');},
 };
}
