import {createHash} from 'node:crypto';
export type MediaRequestAdmission={admit(owner:string,keyHash:string,bodyHash:string):Promise<boolean>};
export function mediaRequestBinding(key:unknown,body:unknown):{keyHash:string;bodyHash:string}|undefined{
 if(typeof key!=='string'||!key.trim()||key.length>200||!/^[\x21-\x7e]+$/.test(key))return;
 const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)])):value;
 return {keyHash:createHash('sha256').update(key).digest('hex'),bodyHash:createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex')};
}
export function createSupabaseMediaRequestAdmission(options:{url:string;serviceRoleKey:string;fetchImpl?:typeof fetch}):MediaRequestAdmission{
 const origin=new URL(options.url),transport=options.fetchImpl??fetch;
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||!options.serviceRoleKey.trim())throw Error('Invalid media request store configuration');
 return {async admit(owner,keyHash,bodyHash){
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(owner)||![keyHash,bodyHash].every(v=>/^[a-f0-9]{64}$/.test(v)))throw Error('Invalid media request binding');
  try{const response=await transport(`${origin.origin}/rest/v1/rpc/admit_media_publish_request`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{apikey:options.serviceRoleKey,authorization:`Bearer ${options.serviceRoleKey}`,'content-type':'application/json'},body:JSON.stringify({p_owner:owner,p_key_hash:keyHash,p_body_hash:bodyHash})});
   if(!response.ok||!response.body){await response.body?.cancel();throw Error('Unavailable');}const reader=response.body.getReader();let bytes=0,text='';const decoder=new TextDecoder();try{while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.length;if(bytes>16)throw Error('Oversized response');text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}if(!['true','false'].includes(text.trim()))throw Error('Invalid response');return text.trim()==='true';
  }catch{throw Error('Media request admission unavailable');}
 }};
}
