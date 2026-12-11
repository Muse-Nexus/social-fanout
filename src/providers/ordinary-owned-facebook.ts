import {createCapturedFacebookPublisher} from './facebook-captured-publication.js';
import {sendFacebookVideoUpload} from './facebook-video-upload.js';
import type {OrdinaryOwnedSend,OrdinaryOwnedReceipt} from '../lib/ordinary-owned-feature.js';
/** Frozen authority only, one invocation, no token refresh/fallback/native retry. */
export function createOrdinaryOwnedFacebookSender(options:{graphApiVersion:string;fetchImpl?:typeof fetch;now?:()=>number}){
 if(!/^v\d{1,2}\.\d{1,2}$/u.test(options.graphApiVersion))throw Error('ordinary_owned_graph_version');
 const transport=options.fetchImpl??fetch,clock=options.now??Date.now,image=createCapturedFacebookPublisher({...options,fetchImpl:transport});
 return async(context:OrdinaryOwnedSend):Promise<OrdinaryOwnedReceipt>=>{
  const {request,credentials,asset,attempt,expiresAt,url}=context;
  if(request.provider!=='meta'||request.platform!=='facebook'||!request.pageId||!/^\d{1,40}$/u.test(request.pageId)||request.mediaAssetIds?.length!==1||request.mediaAssetIds[0]!==asset.id||attempt.assetId!==asset.id||asset.status!=='verified'||expiresAt<=clock()||expiresAt>clock()+120000||!credentials.pageAccessToken||credentials.pageAccessToken.length>16384||/[\x00-\x1f\x7f]/u.test(credentials.pageAccessToken))throw Error('ordinary_owned_send_invalid');
  if(asset.mime==='video/mp4'){
   if(attempt.mediaKind!=='video')throw Error('ordinary_owned_kind_invalid');
   const receipt=await sendFacebookVideoUpload({fetchImpl:transport,url:`https://graph.facebook.com/${options.graphApiVersion}/${request.pageId}/videos`,videoUrl:url,text:request.text,pageAccessToken:credentials.pageAccessToken});
   return {outcome:'accepted',nativeReceiptId:receipt.id};
  }
  if(attempt.mediaKind!=='image')throw Error('ordinary_owned_kind_invalid');
  const id=await image({authority:{admissionExpiresAt:expiresAt},pageId:request.pageId,pageAccessToken:credentials.pageAccessToken,request:{text:request.text,mediaUrls:[url]}});
  return {outcome:'published',nativeReceiptId:id};
 };
}
