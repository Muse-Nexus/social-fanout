import type { UploadMime } from "./media-upload-policy.js";
export type MediaAsset = {
  id: string; ownerKeyId: string; objectPath: string; mime: UploadMime; bytes: number;
  status: "reserved" | "verifying" | "verified" | "canceled" | "rejected";
  authorizationExpiresAt: number; reservedBytes: number; verificationClaim?: string;
};
export type MediaCapacity = { ownerBytes: number; globalBytes: number; pendingPerOwner: number };
/** No production implementation exists in this preparatory slice.
 * A durable implementation MUST use transactions/row locks, not read-then-write.
 * Each method is tenant-scoped and atomic. Canceled/rejected reservations retain
 * capacity until signed upload authorization expires AND physical cleanup succeeds.
 * Cleanup must not delete assets referenced by queued/scheduled/processing jobs.
 */
export interface MediaAssetStore {
  readonly durable: boolean;
  recordUploadSign?(ownerKeyId:string,id:string,evidence:{outcome:'unknown'}|{outcome:'issued';assetId:string;bucket:string;objectPath:string;expiresAt:number}):Promise<{state:'issued';expiresAt:number}|{state:'unknown'|'conflict'}>;
  reserve(asset: MediaAsset, capacity: MediaCapacity): Promise<boolean>;
  getOwned(ownerKeyId: string, id: string): Promise<MediaAsset | undefined>;
  /** CAS reserved -> verifying; only one claim wins; reject expired authorization. */
  claimVerification(ownerKeyId: string, id: string, claim: string, now: number): Promise<MediaAsset | undefined>;
  /** CAS verifying+claim -> terminal. A canceled/rebound/stale claim never wins. */
  finishVerification(ownerKeyId: string, id: string, claim: string, verified: boolean): Promise<MediaAsset | undefined>;
  /** Terminal tombstone; never erase row or release quota on browser cancellation. */
  cancel(ownerKeyId: string, id: string): Promise<MediaAsset | undefined>;
}
