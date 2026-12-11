import type {MediaOperationBinding} from '../src/lib/media-operation-receipt.js';
import type {MediaAsset} from '../src/lib/media-asset-store.js';
import type {PublishRequest} from '../src/adapters/types.js';
export const mediaAssetId='00000000-0000-4000-8000-000000000001';
export const mediaConnectionId='00000000-0000-4000-8000-000000000002';
export const mediaNonce='00000000-0000-4000-8000-000000000003';
export const mediaAsset:MediaAsset={id:mediaAssetId,ownerKeyId:'owner',objectPath:`assets/${mediaAssetId}.jpg`,mime:'image/jpeg',bytes:100,status:'verified',authorizationExpiresAt:100000,reservedBytes:52428800};
export const mediaRequest:PublishRequest={accountId:mediaConnectionId,connectionId:mediaConnectionId,pageId:'741',provider:'meta',platform:'facebook',text:'Authoritative stored draft',mediaAssetIds:[mediaAssetId],scheduledAt:null};
export function mediaBinding(claim=mediaNonce):MediaOperationBinding{return{protocolVersion:2,operationId:mediaNonce,ownerKeyId:'owner',customerOwnerId:'00000000-0000-4000-8000-000000000004',keyFingerprint:'f'.repeat(64),jobId:'job',claim,provider:'meta',platform:'facebook',connectionId:mediaConnectionId,nativeTargetId:'741',requestDigest:'a'.repeat(64),authorityDigest:'b'.repeat(64),assetIds:[mediaAssetId],expiresAt:100000};}
export const mediaReceipt={outcome:'accepted' as const,provider:'meta' as const,nativeTargetId:'741',nativeReceiptId:'741_99'};
