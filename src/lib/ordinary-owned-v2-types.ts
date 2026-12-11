import type {OrdinaryOwnedActor} from './ordinary-owned-store.js';
import type {MediaAsset} from './media-asset-store.js';
export type OwnedTarget={provider:string;platform:string;connectionId:string;targetKind:string;targetId:string};
export type OwnedV2Request={protocol:'ordinary-owned-v2';mediaAssetIds:[string];text:string;targets:OwnedTarget[];scheduledAt?:string;firstComment?:{commentsConnectionId:string;text:string}};
export type OwnedResolvedTarget=Omit<OwnedTarget,'targetId'>&{nativeTargetId:string;expectedCredentials:Record<string,unknown>};
export type OwnedChild={id:string;jobId:string;commandId:string;assetId:string;ownerId:string;keyId:string;keyFingerprint:string;provider:string;platform:string;connectionId:string;targetKind:string;nativeTargetId:string;state:string;mediaKind:'image'|'video';receipt?:{outcome:string;nativeReceiptId:string};reason?:string;errorCode?:string;firstComment?:{state:'pending'|'confirmed'|'unknown'|'blocked'}};
export type OwnedCommand={id:string;assetId:string;deadline:number;historyPartial:boolean;scheduledAt?:string|null;children:OwnedChild[]};
export type OwnedSend={attempt:OwnedChild;asset:MediaAsset;request:Record<string,unknown>;credentials:Record<string,unknown>;expiresAt:number;url:string};
export type OwnedReceipt={outcome:'published'|'accepted';nativeReceiptId:string};
export type OwnedV2Resolver={inventory(who:OrdinaryOwnedActor):Promise<Array<OwnedTarget&{label:string}>>;resolve(who:OrdinaryOwnedActor,targets:OwnedTarget[]):Promise<OwnedResolvedTarget[]>};
export const OWNED_CAPABILITIES=[
 {provider:'meta',platform:'facebook',mimes:['image/jpeg','image/png'],maxBytes:8388608,targetKinds:['page'],maxMedia:1},
 {provider:'meta',platform:'facebook',mimes:['video/mp4'],maxBytes:52428800,targetKinds:['page'],maxMedia:1},
 {provider:'instagram',platform:'instagram',mimes:['image/jpeg'],maxBytes:8388608,targetKinds:['account'],maxMedia:1},
 {provider:'instagram',platform:'instagram',mimes:['video/mp4'],maxBytes:52428800,targetKinds:['account'],maxMedia:1},
 {provider:'threads',platform:'threads',mimes:['image/jpeg','image/png'],maxBytes:8388608,targetKinds:['account'],maxMedia:1},
 {provider:'linkedin',platform:'linkedin',mimes:['image/jpeg','image/png'],maxBytes:8388608,targetKinds:['member','organization'],maxMedia:1},
 {provider:'linkedin-pages',platform:'linkedin',mimes:['image/jpeg','image/png'],maxBytes:8388608,targetKinds:['organization'],maxMedia:1},
 {provider:'bluesky',platform:'bluesky',mimes:['image/jpeg','image/png'],maxBytes:1000000,targetKinds:['account'],maxMedia:1},
] as const;
export const ownedBudget=(platform:string,mediaKind?:string)=>platform==='instagram'&&mediaKind==='video'?180000:({facebook:20000,instagram:60000,threads:30000,linkedin:45000,bluesky:45000}[platform]??0);
