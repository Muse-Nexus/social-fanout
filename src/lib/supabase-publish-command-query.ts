/** Fixed committed RPC transport. No SQL execution endpoint, retries, startup or activation. */
export type PublishCommittedQuery=(sql:string,args:unknown[])=>Promise<{rows:Record<string,unknown>[]}>
export type PublishRpcOptions={url:string;serviceRoleKey:string;fetchImpl?:typeof fetch};
type Entry={family:'comment'|'quota';source:string;target:string;params:readonly {name:string;type:string;nullable:boolean}[]};
const entries:readonly Entry[]=[
 {"family":"comment","source":"first_comment_authority.admit_intent","target":"fb_comment_admit_intent","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fingerprint","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false},{"name":"p_job","type":"text","nullable":false},{"name":"p_publishing_connection","type":"uuid","nullable":false},{"name":"p_page","type":"text","nullable":false},{"name":"p_comments_connection","type":"uuid","nullable":false},{"name":"p_text","type":"text","nullable":false},{"name":"p_parent_request","type":"jsonb","nullable":false},{"name":"p_snapshot_hash","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.admit_publication","target":"fb_comment_admit_publication","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false},{"name":"p_nonce","type":"uuid","nullable":false},{"name":"p_snapshot_hash","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.begin_dispatch","target":"fb_comment_begin_dispatch","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false},{"name":"p_nonce","type":"uuid","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.cancel","target":"fb_comment_cancel","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false},{"name":"p_nonce","type":"uuid","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.claim","target":"fb_comment_claim","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false},{"name":"p_nonce","type":"uuid","nullable":false},{"name":"p_expected_hash","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.confirm_publication","target":"fb_comment_confirm_publication","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_job","type":"text","nullable":false},{"name":"p_nonce","type":"uuid","nullable":false},{"name":"p_post","type":"text","nullable":true}]},
 {"family":"comment","source":"first_comment_authority.finish","target":"fb_comment_finish","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false},{"name":"p_nonce","type":"uuid","nullable":false},{"name":"p_receipt","type":"text","nullable":true}]},
 {"family":"comment","source":"first_comment_authority.inspect_claim","target":"fb_comment_inspect_claim","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.inspect_due","target":"fb_comment_inspect_due","params":[{"name":"p_job","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.inspect_intent","target":"fb_comment_inspect_intent","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fingerprint","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false},{"name":"p_job","type":"text","nullable":false},{"name":"p_publishing_connection","type":"uuid","nullable":false},{"name":"p_page","type":"text","nullable":false},{"name":"p_comments_connection","type":"uuid","nullable":false},{"name":"p_text","type":"text","nullable":false},{"name":"p_parent_request","type":"jsonb","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.inspect_publication","target":"fb_comment_inspect_publication","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_intent","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_account","target":"fb_comment_request_account","params":[{"name":"p_job","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_account_due","target":"fb_comment_request_account_due","params":[{"name":"p_limit","type":"integer","nullable":false},{"name":"p_after_job","type":"text","nullable":true}]},
 {"family":"comment","source":"first_comment_authority.request_admit","target":"fb_comment_request_admit","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fp","type":"text","nullable":false},{"name":"p_request_key","type":"text","nullable":false},{"name":"p_parent","type":"jsonb","nullable":false},{"name":"p_snapshot_hash","type":"text","nullable":false},{"name":"p_policy","type":"jsonb","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_cancel","target":"fb_comment_request_cancel","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fp","type":"text","nullable":false},{"name":"p_job","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_capabilities","target":"fb_comment_request_capabilities","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fp","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_comment_due","target":"fb_comment_request_comment_due","params":[{"name":"p_limit","type":"integer","nullable":false},{"name":"p_after_job","type":"text","nullable":true}]},
 {"family":"comment","source":"first_comment_authority.request_due","target":"fb_comment_request_due","params":[{"name":"p_job","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_hold_due","target":"fb_comment_request_hold_due","params":[{"name":"p_job","type":"text","nullable":false},{"name":"p_snapshot_hash","type":"text","nullable":false},{"name":"p_reason","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_inspect","target":"fb_comment_request_inspect","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fp","type":"text","nullable":false},{"name":"p_request_key","type":"text","nullable":false},{"name":"p_parent","type":"jsonb","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_lookup","target":"fb_comment_request_lookup","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fp","type":"text","nullable":false},{"name":"p_request_key","type":"text","nullable":false},{"name":"p_parent","type":"jsonb","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_parent_due","target":"fb_comment_request_parent_due","params":[{"name":"p_limit","type":"integer","nullable":false},{"name":"p_after_job","type":"text","nullable":true}]},
 {"family":"comment","source":"first_comment_authority.request_recheck","target":"fb_comment_request_recheck","params":[{"name":"p_job","type":"text","nullable":false},{"name":"p_snapshot_hash","type":"text","nullable":false},{"name":"p_policy","type":"jsonb","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_status","target":"fb_comment_request_status","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fp","type":"text","nullable":false},{"name":"p_job","type":"text","nullable":false}]},
 {"family":"comment","source":"first_comment_authority.request_status_by_key","target":"fb_comment_request_status_by_key","params":[{"name":"p_owner","type":"uuid","nullable":false},{"name":"p_key","type":"text","nullable":false},{"name":"p_fp","type":"text","nullable":false},{"name":"p_request_key","type":"text","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_accept","target":"publish_quota_accept","params":[{"name":"p_operation_id","type":"text","nullable":false},{"name":"p_dispatch_token","type":"uuid","nullable":false},{"name":"p_receipt","type":"jsonb","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_account","target":"publish_quota_account","params":[{"name":"p_operation_id","type":"text","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_account_due","target":"publish_quota_account_due","params":[{"name":"p_after","type":"text","nullable":true},{"name":"p_limit","type":"integer","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_begin","target":"publish_quota_begin","params":[{"name":"p_operation_id","type":"text","nullable":false},{"name":"p_admission_token","type":"uuid","nullable":false},{"name":"p_snapshot_hash","type":"text","nullable":false},{"name":"p_policy","type":"jsonb","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_bind_x","target":"publish_quota_bind_x","params":[{"name":"p_operation_id","type":"text","nullable":false},{"name":"p_admission_token","type":"uuid","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_cancel","target":"publish_quota_cancel","params":[{"name":"p_operation_id","type":"text","nullable":false},{"name":"p_admission_token","type":"uuid","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_cancel_job","target":"publish_quota_cancel_job","params":[{"name":"p_scope","type":"jsonb","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_command_admit","target":"publish_quota_command_admit","params":[{"name":"p_actor","type":"jsonb","nullable":false},{"name":"p_request_key","type":"text","nullable":false},{"name":"p_command","type":"jsonb","nullable":false},{"name":"p_targets","type":"jsonb","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_command_lookup","target":"publish_quota_command_lookup","params":[{"name":"p_actor","type":"jsonb","nullable":false},{"name":"p_request_key","type":"text","nullable":false},{"name":"p_command","type":"jsonb","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_command_status","target":"publish_quota_command_status","params":[{"name":"p_actor","type":"jsonb","nullable":false},{"name":"p_request_key","type":"text","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_inspect","target":"publish_quota_inspect","params":[{"name":"p_scope","type":"jsonb","nullable":false},{"name":"p_request","type":"jsonb","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_inspect_intake","target":"publish_quota_inspect_intake","params":[{"name":"p_job_id","type":"text","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_inspect_operation","target":"publish_quota_inspect_operation","params":[{"name":"p_operation_id","type":"text","nullable":false},{"name":"p_admission_token","type":"uuid","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_inspect_scheduled","target":"publish_quota_inspect_scheduled","params":[{"name":"p_job_id","type":"text","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_intake_due","target":"publish_quota_intake_due","params":[{"name":"p_after","type":"text","nullable":true},{"name":"p_limit","type":"integer","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_reject_undispatched","target":"publish_quota_reject_undispatched","params":[{"name":"p_scope","type":"jsonb","nullable":false},{"name":"p_request","type":"jsonb","nullable":false},{"name":"p_reason","type":"text","nullable":false},{"name":"p_admission_token","type":"uuid","nullable":true}]},
 {"family":"quota","source":"public.publish_quota_reserve","target":"publish_quota_reserve","params":[{"name":"p_scope","type":"jsonb","nullable":false},{"name":"p_request","type":"jsonb","nullable":false},{"name":"p_snapshot_hash","type":"text","nullable":false},{"name":"p_policy","type":"jsonb","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_status","target":"publish_quota_status","params":[{"name":"p_scope","type":"jsonb","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_unknown","target":"publish_quota_unknown","params":[{"name":"p_operation_id","type":"text","nullable":false},{"name":"p_dispatch_token","type":"uuid","nullable":false}]},
 {"family":"quota","source":"public.publish_quota_x_due","target":"publish_quota_x_due","params":[{"name":"p_after","type":"text","nullable":true},{"name":"p_limit","type":"integer","nullable":false}]}
];
const limit=4*1024*1024;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function jsonValue(value:unknown,seen=new Set<object>(),depth=0):boolean{
 if(depth>40)return false;
 if(value===null||typeof value==='boolean'||typeof value==='string')return true;
 if(typeof value==='number')return Number.isFinite(value);
 if(!value||typeof value!=='object'||seen.has(value))return false;
 if(!Array.isArray(value)&&Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)return false;
 seen.add(value);const valid=Object.values(value).every(v=>jsonValue(v,seen,depth+1));seen.delete(value);return valid;
}
function valid(value:unknown,p:Entry['params'][number]):boolean{
 if(value===null)return p.nullable;
 if(p.type==='uuid')return typeof value==='string'&&uuid.test(value);
 if(p.type==='integer')return Number.isInteger(value)&&Number(value)>=-2147483648&&Number(value)<=2147483647;
 if(p.type==='text')return typeof value==='string'&&value.length<=200000&&!value.includes('\0');
 return p.type==='jsonb'&&value!==null&&typeof value==='object'&&jsonValue(value);
}
function committedTransport(options:PublishRpcOptions){
 const origin=new URL(options.url),transport=options.fetchImpl??fetch;
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||typeof options.serviceRoleKey!=='string'||!options.serviceRoleKey.trim()||/[\x00-\x1f\x7f]/u.test(options.serviceRoleKey))throw Error('publish_rpc_invalid_configuration');
 return async(target:string,body:string):Promise<unknown>=>{
  try{
   const response=await transport(origin.origin+'/rest/v1/rpc/'+target,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{apikey:options.serviceRoleKey,authorization:'Bearer '+options.serviceRoleKey,'content-type':'application/json'},body});
   if(!response.ok||response.redirected||!response.body){await response.body?.cancel();throw Error();}
   const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let size=0,text='';
   try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>limit)throw Error();text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
   const result:unknown=JSON.parse(text);
   if(result!==null&&typeof result!=='boolean'&&typeof result!=='object')throw Error();
   return result;
  }catch{throw Error('publish_rpc_unavailable');}
 };
}
function create(family:Entry['family'],options:PublishRpcOptions):PublishCommittedQuery{
 const rpc=committedTransport(options);
 const registry=new Map(entries.filter(e=>e.family===family).map(e=>['select '+e.source+'('+e.params.map((_,i)=>'$'+(i+1)).join(',')+') as result',e]));
 return async(sql,args)=>{
  const entry=registry.get(sql);
  if(!entry||!Array.isArray(args)||args.length!==entry.params.length||entry.params.some((p,i)=>!valid(args[i],p)))throw Error('publish_rpc_invalid_operation');
  let body:string;try{body=JSON.stringify(Object.fromEntries(entry.params.map((p,i)=>[p.name,args[i]])));if(Buffer.byteLength(body)>limit)throw Error();}catch{throw Error('publish_rpc_invalid_operation');}
  return {rows:[{result:await rpc(entry.target,body)}]};
 };
}
export const createSupabasePublishQuotaQuery=(options:PublishRpcOptions):PublishCommittedQuery=>create('quota',options);
export const createSupabaseFirstCommentQuery=(options:PublishRpcOptions):PublishCommittedQuery=>create('comment',options);
/** Fixed read-only projection only; caller validates readiness and independent attestation. */
export function createSupabasePublishingReadinessReader(options:PublishRpcOptions):()=>Promise<unknown>{
 const rpc=committedTransport(options);
 return ()=>rpc('fb_publishing_runtime_readiness','{}');
}
