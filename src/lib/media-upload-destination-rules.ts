import {ownedMediaImageFormat, supportsOwnedMediaSnapshot, supportsOwnedMediaVideo} from './media-asset-provider-policy.js';
import {PUBLISHING_CONTRACTS} from '../providers/publishing-capabilities.js';
import type {ProviderPublishingContract} from '../providers/types.js';
export type MediaUploadDestinationRule={provider:string;platform:string;imageMimes:string[];imageMaxBytes:number;imageMaxCount:number;videoMaxBytes:number;videoMaxCount:number;reason?:string};
/** Public implemented-format limits, not a claim that a connection has permission. */
export function mediaUploadDestinationRules():MediaUploadDestinationRule[]{
 const result:MediaUploadDestinationRule[]=[];
 for(const[provider,contracts]of Object.entries(PUBLISHING_CONTRACTS))for(const contract of contracts as ProviderPublishingContract[]){
  const advertisedImage=contract.formats.find(f=>f.id==='image'||f.id==='images');
  const image=advertisedImage?ownedMediaImageFormat(provider,advertisedImage):undefined;
  const video=supportsOwnedMediaVideo(provider,contract.platform)?contract.formats.find(f=>f.id==='video'||f.id==='reel'):undefined;
  const reason=provider==='reddit'||provider==='discord'?'This integration keeps an external media link; expiring private uploads are not supported.':provider==='tiktok'?'TikTok needs its dedicated privacy and disclosure review.':provider==='resend'||provider==='twilio'?'Attachments are not implemented for this destination.':!supportsOwnedMediaSnapshot(provider,contract.platform)?'Private uploads require an immutable account authorization; this destination is not yet enabled.':undefined;
  result.push({provider,platform:contract.platform,imageMimes:!reason&&image?(contract.platform==='instagram'?['image/jpeg']:['image/jpeg','image/png']):[],imageMaxBytes:Math.min(8*1024*1024,image?.maxBytesPerMedia??Infinity),imageMaxCount:!reason&&image?image.media.max:0,videoMaxBytes:50*1024*1024,videoMaxCount:!reason&&video?video.media.max:0,...(reason?{reason}:{})});
 }
 return result;
}
