import {mediaUploadDestinationRules,type MediaUploadDestinationRule} from "../lib/media-upload-destination-rules.js";
import { randomUUID } from "node:crypto";
import { Router } from "express";
import type { MediaAsset, MediaAssetStore, MediaCapacity } from "../lib/media-asset-store.js";
import { MAX_UPLOAD_BYTES, PROVIDER_UPLOAD_TOKEN_MS, UPLOAD_AUTHORIZATION_MS, UPLOAD_TYPES, uploadIntent, verifyUpload, type InspectedUpload } from "../lib/media-upload-policy.js";

/** Injected contract only: no Supabase client, credentials, bucket creation,
 * or production adapter in this slice. Issuance MUST be immutable/no-upsert,
 * path-bound and limited to MAX_UPLOAD_BYTES. Provider token lifetime is <=2h;
 * the reservation adds a bounded issuance window. Our UI uses STANDARD uploads,
 * but signed tokens may also initiate TUS sessions. Durable cleanup MUST retain
 * capacity for at least24h after authorization expiry, then confirm deletion.
 * inspect MUST read trusted object metadata and bounded actual first/last bytes
 * of that same immutable object, not browser-supplied descriptions.
 */
export interface MediaUploadStorage {
  issue(asset: MediaAsset): Promise<{ url: string; token: string; authorizationExpiresAt?:number }>;
  inspect(asset: MediaAsset): Promise<InspectedUpload>;
}
export type MediaAssetsOptions = {
  enabled?: boolean; store?: MediaAssetStore; storage?: MediaUploadStorage;
  allowedOwnerKeyIds?: ReadonlySet<string>;
  requireUploadSignReceipt?: boolean;
  destinationRules?: readonly MediaUploadDestinationRule[];
  allowedUploadMimes?: readonly string[];
  browserConfiguration?: {storageOrigin:string;bucket:string};
  capacity?: MediaCapacity; now?: () => number;
};
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const publicAsset = (asset: MediaAsset) => ({ id: asset.id, status: asset.status, mime: asset.mime, bytes: asset.bytes });
export function createMediaAssetsRouter(options: MediaAssetsOptions = {}): Router {
  const router = Router();
  const now = options.now ?? Date.now;
  const safeNow = (): number => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(value + UPLOAD_AUTHORIZATION_MS)) throw Error("invalid upload clock");
    return value;
  };
  const configured=()=>{const cap=options.capacity;return options.enabled===true&&options.store?.durable===true&&Boolean(options.storage)&&Boolean(cap)&&[cap!.ownerBytes,cap!.globalBytes,cap!.pendingPerOwner].every(n=>Number.isSafeInteger(n)&&n>0)&&cap!.ownerBytes>=MAX_UPLOAD_BYTES&&cap!.globalBytes>=cap!.ownerBytes;};
  router.get("/v1/media-assets/config",(req,res)=>{
    res.set("Cache-Control","no-store");
    if(!req.apiKeyRecordId)return res.status(401).json({ok:false,error:{code:"durable_key_required"}});
    const available=configured()&&Boolean(options.browserConfiguration)&&(!options.allowedOwnerKeyIds||options.allowedOwnerKeyIds.has(req.apiKeyRecordId));
    return res.json({ok:true,available,...(available?{...options.browserConfiguration,destinations:options.destinationRules??mediaUploadDestinationRules()}: {})});
  });
  // Disabled unless explicit reviewed configuration is injected.
  router.use("/v1/media-assets", (req,res,next) => {
    res.set("Cache-Control", "no-store");
    if (!req.apiKeyRecordId) return res.status(401).json({ok:false,error:{code:"durable_key_required"}});
    if(options.allowedOwnerKeyIds&&!options.allowedOwnerKeyIds.has(req.apiKeyRecordId))return res.status(403).json({ok:false,error:{code:"uploads_not_enabled_for_key"}});
    const cap = options.capacity;
    if (options.enabled !== true || options.store?.durable !== true || !options.storage || !cap ||
      ![cap.ownerBytes,cap.globalBytes,cap.pendingPerOwner].every((n) => Number.isSafeInteger(n) && n > 0) || cap.ownerBytes < MAX_UPLOAD_BYTES || cap.globalBytes < cap.ownerBytes) {
      return res.status(503).json({ok:false,error:{code:"uploads_unavailable"}});
    }
    next();
  });
  router.post("/v1/media-assets", async (req,res) => {
    const intent = uploadIntent(req.body);
    if (!intent) return res.status(400).json({ok:false,error:{code:"invalid_upload_intent"}});
    if(options.allowedUploadMimes&&!options.allowedUploadMimes.includes(intent.mime))return res.status(422).json({ok:false,error:{code:"upload_format_unavailable",message:"This upload format is not enabled for the guarded publishing lane."}});
    if(options.requireUploadSignReceipt&&!options.store?.recordUploadSign)return res.status(503).json({ok:false,error:{code:"upload_signing_receipt_unavailable"}});
    let reservedAt: number;
    try { reservedAt = safeNow(); } catch { return res.status(503).json({ok:false,error:{code:"upload_clock_unavailable"}}); }
    const id = randomUUID();
    // UUID alone prevents cross-owner path inference and forbids user filenames.
    const asset: MediaAsset = {id,ownerKeyId:req.apiKeyRecordId!,objectPath:`assets/${id}.${UPLOAD_TYPES[intent.mime].extension}`,
      ...intent,status:"reserved",authorizationExpiresAt:reservedAt+UPLOAD_AUTHORIZATION_MS,reservedBytes:MAX_UPLOAD_BYTES};
    try {
      if (!await options.store!.reserve(Object.freeze({...asset}),options.capacity!)) return res.status(429).json({ok:false,error:{code:"upload_capacity_exhausted"}});
      try {
        const matches = (current: MediaAsset | undefined) => current?.status === "reserved" &&
          current.id === id && current.ownerKeyId === asset.ownerKeyId && current.objectPath === asset.objectPath &&
          current.mime === asset.mime && current.bytes === asset.bytes && current.authorizationExpiresAt === asset.authorizationExpiresAt && current.reservedBytes === asset.reservedBytes;
        const beforeIssue = await options.store!.getOwned(asset.ownerKeyId,id);
        if (!matches(beforeIssue) || safeNow() >= asset.authorizationExpiresAt - PROVIDER_UPLOAD_TOKEN_MS) throw Error("stale reservation");
        const upload = await options.storage!.issue(Object.freeze({...asset}));
        const url = new URL(upload.url);
        if (url.protocol !== "https:" || url.username || url.password || (typeof upload.token !== "string" || !upload.token.trim())) throw Error("invalid upload capability");
        if(options.requireUploadSignReceipt){
          const expiresAt=upload.authorizationExpiresAt;
          if(!Number.isSafeInteger(expiresAt)||expiresAt!<=safeNow()||expiresAt!>asset.authorizationExpiresAt||!options.browserConfiguration)throw Error("invalid upload expiry");
          const receipt=await options.store!.recordUploadSign!(asset.ownerKeyId,id,{outcome:'issued',assetId:id,bucket:options.browserConfiguration.bucket,objectPath:asset.objectPath,expiresAt:expiresAt!});
          if(receipt.state!=='issued'||receipt.expiresAt!==expiresAt)throw Error("upload signing receipt uncertain");
        }
        // A request cancelled while issuance was in flight must not expose a token.
        const current = await options.store!.getOwned(asset.ownerKeyId,id);
        if (!matches(current) || safeNow() >= asset.authorizationExpiresAt) throw Error("stale reservation");
        return res.status(201).json({ok:true,asset:publicAsset(asset),upload,authorizationExpiresAt:asset.authorizationExpiresAt});
      } catch {
        if(options.requireUploadSignReceipt)await options.store!.recordUploadSign!(asset.ownerKeyId,id,{outcome:'unknown'}).catch(()=>undefined);
        await options.store!.cancel(asset.ownerKeyId,id);
        return res.status(503).json({ok:false,error:{code:"upload_authorization_failed"}});
      }
    } catch { return res.status(503).json({ok:false,error:{code:"upload_store_unavailable"}}); }
  });
  router.get("/v1/media-assets/:id", async (req,res) => {
    try {
      const asset = idPattern.test(String(req.params.id)) ? await options.store!.getOwned(req.apiKeyRecordId!,String(req.params.id)) : undefined;
      return asset ? res.json({ok:true,asset:publicAsset(asset)}) : res.status(404).json({ok:false,error:{code:"asset_not_found"}});
    } catch { return res.status(503).json({ok:false,error:{code:"upload_store_unavailable"}}); }
  });
  router.post("/v1/media-assets/:id/finalize", async (req,res) => {
    const id = String(req.params.id), owner = req.apiKeyRecordId!, claim = randomUUID();
    try {
      if (!idPattern.test(id) || !await options.store!.getOwned(owner,id)) return res.status(404).json({ok:false,error:{code:"asset_not_found"}});
      const asset = await options.store!.claimVerification(owner,id,claim,safeNow());
      if (!asset) return res.status(409).json({ok:false,error:{code:"asset_not_finalizable"}});
      let verified = false;
      try { verified = verifyUpload(asset,await options.storage!.inspect(asset)); } catch { /* Fail closed; no upstream detail/token echoed. */ }
      const completed = await options.store!.finishVerification(owner,id,claim,verified);
      if (!completed) return res.status(409).json({ok:false,error:{code:"asset_changed"}});
      return res.status(verified ? 200 : 422).json({ok:verified,asset:publicAsset(completed)});
    } catch { return res.status(503).json({ok:false,error:{code:"upload_store_unavailable"}}); }
  });
  router.delete("/v1/media-assets/:id", async (req,res) => {
    try {
      const id=String(req.params.id),owner=req.apiKeyRecordId!;
      const existing=idPattern.test(id)?await options.store!.getOwned(owner,id):undefined;
      if(!existing)return res.status(404).json({ok:false,error:{code:"asset_not_found"}});
      const asset=await options.store!.cancel(owner,id);
      return asset ? res.json({ok:true,asset:publicAsset(asset)}) : res.status(409).json({ok:false,error:{code:"asset_in_use",message:"This media is in a publishing operation. Its outcome must be resolved before removal."}});
    } catch { return res.status(503).json({ok:false,error:{code:"upload_store_unavailable"}}); }
  });
  return router;
}
