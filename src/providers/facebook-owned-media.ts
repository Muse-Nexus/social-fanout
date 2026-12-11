import type {PublishRequest} from '../adapters/types.js';
import {createCapturedFacebookPublisher} from './facebook-captured-publication.js';
import {parseMediaOperationBinding,parseMediaReceipt,type MediaOperationBinding,type MediaNativeReceipt} from '../lib/media-operation-receipt.js';
import type {MediaReceiptRead,MediaReadOutcome} from '../lib/media-receipt-reconciliation.js';
export type CapturedOwnedMediaSend={firstCommentAuthorized?:true;binding:MediaOperationBinding;request:PublishRequest;mediaUrls:readonly string[];credentials:Record<string,unknown>};
function token(credentials:Record<string,unknown>):string{const value=credentials.pageAccessToken;if(typeof value!=='string'||!value.trim()||value.length>16384||/[\x00-\x1f\x7f]/u.test(value))throw Error('media_read_authority_unavailable');return value;}
/** Single image only. A successful native response is acceptance; publication
 * is separately verified against the persisted exact Page post. No token refresh. */
export function createCapturedFacebookMediaAdapter(options:{graphApiVersion:string;fetchImpl:typeof fetch;now?:()=>number}){
 const publish=createCapturedFacebookPublisher(options),clock=options.now??Date.now;
 return{
  async send(context:CapturedOwnedMediaSend):Promise<MediaNativeReceipt>{const b=parseMediaOperationBinding(context.binding),r=context.request;
   if(context.mediaUrls.length!==1||r.platform!=='facebook'||r.provider!=='meta'||r.accountId!==b.connectionId||r.connectionId!==b.connectionId||r.pageId!==b.nativeTargetId||typeof r.text!=='string'||(Object.hasOwn(r,'firstComment')&&context.firstCommentAuthorized!==true))throw Error('media_publication_binding_invalid');
   const id=await publish({authority:{admissionExpiresAt:b.expiresAt},pageId:b.nativeTargetId,pageAccessToken:token(context.credentials),request:{text:r.text,mediaUrls:[...context.mediaUrls]}});
   return parseMediaReceipt({outcome:'accepted',provider:'meta',nativeTargetId:b.nativeTargetId,nativeReceiptId:id},b);
  },
  async verify(read:Readonly<MediaReceiptRead>):Promise<MediaReadOutcome>{const b=parseMediaOperationBinding(read);parseMediaReceipt({outcome:'accepted',provider:'meta',nativeTargetId:b.nativeTargetId,nativeReceiptId:read.nativeReceiptId},b);
   const unknown:MediaReadOutcome={outcome:'unknown',provider:'meta',nativeTargetId:b.nativeTargetId,nativeReceiptId:read.nativeReceiptId};
   const now=clock();if(!Number.isSafeInteger(now)||now<0||b.expiresAt<=now||b.expiresAt>now+120000)return unknown;
   try{const response=await options.fetchImpl(`https://graph.facebook.com/${options.graphApiVersion}/${read.nativeReceiptId}?fields=id%2Cfrom%2Cis_published`,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:`Bearer ${token(read.credentials)}`}});
    if(!response.ok||!response.body){await response.body?.cancel().catch(()=>{});return unknown;}
    const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let size=0,text='';try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>65536)throw Error('oversize');text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    const value=JSON.parse(text);if(!value||value.error||value.id!==read.nativeReceiptId||!value.from||value.from.id!==b.nativeTargetId||typeof value.is_published!=='boolean')return unknown;
    return{...unknown,outcome:value.is_published?'published':'processing'};
   }catch{return unknown;}
  },
 };
}
