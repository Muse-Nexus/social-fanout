import express from "express";
import request from "supertest";
import { describe,expect,it,vi } from "vitest";
import { createMediaAssetsRouter, type MediaUploadStorage } from "../src/routes/media-assets.js";
import { MAX_UPLOAD_BYTES, UPLOAD_AUTHORIZATION_MS, uploadIntent, verifyUpload } from "../src/lib/media-upload-policy.js";
import type { MediaAsset, MediaAssetStore } from "../src/lib/media-asset-store.js";

// Atomic in-process TEST fixture. Not exported or usable by production runtime.
function fixture() {
  const rows = new Map<string,MediaAsset>();
  const store: MediaAssetStore = {
    durable:true, // Deliberate fake to exercise the unmounted router contract.
    async reserve(asset,cap) {
      const all=[...rows.values()], owned=all.filter(a=>a.ownerKeyId===asset.ownerKeyId);
      if (rows.has(asset.id) || all.reduce((n,a)=>n+a.reservedBytes,0)+asset.reservedBytes>cap.globalBytes || owned.reduce((n,a)=>n+a.reservedBytes,0)+asset.reservedBytes>cap.ownerBytes || owned.filter(a=>a.status!=="verified").length>=cap.pendingPerOwner) return false;
      rows.set(asset.id,{...asset});return true;
    },
    async getOwned(owner,id) {const a=rows.get(id);return a?.ownerKeyId===owner?{...a}:undefined;},
    async claimVerification(owner,id,claim,now) {const a=rows.get(id);if(a?.ownerKeyId!==owner||a.status!=="reserved"||now>=a.authorizationExpiresAt)return; a.status="verifying";a.verificationClaim=claim;return {...a};},
    async finishVerification(owner,id,claim,verified) {const a=rows.get(id);if(a?.ownerKeyId!==owner||a.status!=="verifying"||a.verificationClaim!==claim)return; a.status=verified?"verified":"rejected";return {...a};},
    async cancel(owner,id) {const a=rows.get(id);if(a?.ownerKeyId!==owner)return;a.status="canceled";delete a.verificationClaim;return {...a};},
  };
  const inspect=vi.fn(async()=>({bytes:100,mime:"image/jpeg",prefix:new Uint8Array([255,216,255]),suffix:new Uint8Array([255,217])}));
  const issue=vi.fn(async (_a:MediaAsset)=>({url:"https://storage.example/upload",token:"synthetic-token"}));
  const storage:MediaUploadStorage={issue,inspect};let time=1000;
  function app(enabled=true,durable=true) {
    const app=express();app.use(express.json());app.use((req,_res,next)=>{req.apiKeyRecordId=req.header("test-owner");next();});
    app.use(createMediaAssetsRouter({enabled,store:{...store,durable},storage,now:()=>time,capacity:{ownerBytes:MAX_UPLOAD_BYTES,globalBytes:MAX_UPLOAD_BYTES*2,pendingPerOwner:1}}));return app;
  }
  return {app,store,rows,issue,inspect,setTime:(n:number)=>{time=n;}};
}
const intent={mime:"image/jpeg" as const,bytes:100};
async function reserve(app:express.Express,owner="a") {return request(app).post("/v1/media-assets").set("test-owner",owner).send(intent);}

describe("disabled private upload preparation",()=>{
  it("requires durable owner identity and explicit available durable configuration",async()=>{
    const f=fixture();await request(f.app()).post("/v1/media-assets").send(intent).expect(401);
    await reserve(f.app(false)).then(r=>expect(r.status).toBe(503));await reserve(f.app(true,false)).then(r=>expect(r.status).toBe(503));expect(f.issue).not.toHaveBeenCalled();
  });
  it("reserves worst-case bytes atomically before issuing immutable capabilities",async()=>{
    const f=fixture();const results=await Promise.all([reserve(f.app()),reserve(f.app())]);expect(results.map(r=>r.status).sort()).toEqual([201,429]);expect(f.issue).toHaveBeenCalledTimes(1);
    const [asset]=f.rows.values();expect(asset.reservedBytes).toBe(MAX_UPLOAD_BYTES);expect(asset.objectPath).toMatch(/^assets\/[a-f0-9-]+\.jpg$/);
    expect(JSON.stringify(results.find(r=>r.status===201)!.body)).not.toMatch(/ownerKeyId|objectPath/);
  });
  it("isolates read, finalize and cancel by the authenticated key",async()=>{
    const f=fixture(),app=f.app();const created=await reserve(app);const path='/v1/media-assets/'+created.body.asset.id;
    await request(app).get(path).set('test-owner','b').expect(404);
    await request(app).post(path+'/finalize').set('test-owner','b').expect(404);
    await request(app).delete(path).set('test-owner','b').expect(404);expect(f.inspect).not.toHaveBeenCalled();
    await request(app).post(path+'/finalize').set('test-owner','a').expect(200);
  });
  it("rejects header/size/signature lies and never accepts browser ownership or filenames",async()=>{
    const f=fixture(),app=f.app();await request(app).post('/v1/media-assets').set('test-owner','a').send({...intent,ownerKeyId:'b'}).expect(400);
    const created=await reserve(app);f.inspect.mockResolvedValueOnce({bytes:101,mime:'image/jpeg',prefix:new Uint8Array([255,216,255]),suffix:new Uint8Array([255,217])});
    const r=await request(app).post('/v1/media-assets/'+created.body.asset.id+'/finalize').set('test-owner','a').expect(422);expect(r.body.asset.status).toBe('rejected');
    expect(uploadIntent({mime:'image/svg+xml',bytes:100})).toBeUndefined();expect(uploadIntent({mime:'text/html',bytes:100})).toBeUndefined();
    expect(uploadIntent({mime:'image/jpeg',bytes:9*1024*1024})).toBeUndefined();
    expect(verifyUpload(intent,{bytes:100,mime:'image/jpeg',prefix:new TextEncoder().encode('<html>'),suffix:new Uint8Array([255,217])})).toBe(false);
  });
  it("allows only one finalizer and cancellation fences a late inspection",async()=>{
    const f=fixture(),app=f.app();const created=await reserve(app);const path='/v1/media-assets/'+created.body.asset.id;
    let finish!:(value:Awaited<ReturnType<typeof f.inspect>>)=>void;let started!:()=>void;const waiting=new Promise<void>(r=>started=r);
    f.inspect.mockImplementationOnce(()=>{started();return new Promise(r=>finish=r);});
    const first=request(app).post(path+'/finalize').set('test-owner','a').then(r=>r);await waiting;
    await request(app).post(path+'/finalize').set('test-owner','a').expect(409);
    await request(app).delete(path).set('test-owner','a').expect(200);
    finish({bytes:100,mime:'image/jpeg',prefix:new Uint8Array([255,216,255]),suffix:new Uint8Array([255,217])});expect((await first).status).toBe(409);
    expect(f.rows.get(created.body.asset.id)?.status).toBe('canceled');expect(f.rows.get(created.body.asset.id)?.reservedBytes).toBe(MAX_UPLOAD_BYTES);
    expect((await reserve(app)).status).toBe(429);
  });
  it("rejects expired finalization and does not auto-release uncleaned quota",async()=>{
    const f=fixture(),app=f.app();const created=await reserve(app);f.setTime(1000+UPLOAD_AUTHORIZATION_MS);
    await request(app).post('/v1/media-assets/'+created.body.asset.id+'/finalize').set('test-owner','a').expect(409);expect(f.inspect).not.toHaveBeenCalled();expect((await reserve(app)).status).toBe(429);
  });
  it("tombstones ambiguous capability issuance and does not leak adapter details",async()=>{
    const f=fixture();f.issue.mockRejectedValueOnce(Error('private-service-key'));const res=await reserve(f.app());expect(res.status).toBe(503);expect(JSON.stringify(res.body)).not.toContain('private-service-key');
    expect([...f.rows.values()][0].status).toBe('canceled');expect((await reserve(f.app())).status).toBe(429);
  });
});

it.each([NaN,Infinity,-1,Number.MAX_SAFE_INTEGER])('rejects invalid reservation clocks %s before capability issuance',async(value)=>{
  const f=fixture();f.setTime(value);expect((await reserve(f.app())).status).toBe(503);expect(f.issue).not.toHaveBeenCalled();expect(f.rows.size).toBe(0);
});
it.each([NaN,1000+UPLOAD_AUTHORIZATION_MS])('tombstones if clock fails/expires while issuance is pending: %s',async(value)=>{
  const f=fixture();let finish!:(v:{url:string;token:string})=>void;let started!:()=>void;const ready=new Promise<void>(r=>started=r);
  f.issue.mockImplementationOnce(()=>{started();return new Promise(r=>finish=r);});
  const pending=reserve(f.app());const result=pending.then(r=>r);await ready;f.setTime(value);finish({url:'https://storage.example/upload',token:'synthetic-token'});
  const response=await result;expect(response.status).toBe(503);expect(JSON.stringify(response.body)).not.toContain('synthetic-token');expect([...f.rows.values()][0].status).toBe('canceled');expect([...f.rows.values()][0].reservedBytes).toBe(MAX_UPLOAD_BYTES);
});
it('checks expiry after an awaited reservation before requesting a capability',async()=>{
  const f=fixture(),original=f.store.reserve;f.store.reserve=async(a,c)=>{const result=await original(a,c);f.setTime(a.authorizationExpiresAt);return result;};
  expect((await reserve(f.app())).status).toBe(503);expect(f.issue).not.toHaveBeenCalled();expect([...f.rows.values()][0].status).toBe('canceled');
});
it('does not expose non-string tokens or mismatched asset identities',async()=>{
  const f=fixture();f.issue.mockResolvedValueOnce({url:'https://storage.example/upload',token:123 as unknown as string});expect((await reserve(f.app())).status).toBe(503);
  const other=fixture();other.issue.mockImplementationOnce(async(asset)=>{other.rows.get(asset.id)!.objectPath='assets/rebound.jpg';return {url:'https://storage.example/upload',token:'do-not-return'};});
  const result=await reserve(other.app());expect(result.status).toBe(503);expect(JSON.stringify(result.body)).not.toContain('do-not-return');
});
it('validates MP4 and PNG signatures but does not claim full decoding',()=>{
  const mp4=new Uint8Array(24);new DataView(mp4.buffer).setUint32(0,24);mp4.set(new TextEncoder().encode('ftypisom'),4);
  expect(verifyUpload({mime:'video/mp4',bytes:100},{bytes:100,mime:'video/mp4',prefix:mp4,suffix:new Uint8Array()})).toBe(true);
  mp4.set(new TextEncoder().encode('html'),8);expect(verifyUpload({mime:'video/mp4',bytes:100},{bytes:100,mime:'video/mp4',prefix:mp4,suffix:new Uint8Array()})).toBe(false);
  const png=new Uint8Array(24);png.set([137,80,78,71,13,10,26,10]);png.set(new TextEncoder().encode('IHDR'),12);new DataView(png.buffer).setUint32(16,800);new DataView(png.buffer).setUint32(20,600);const end=new Uint8Array(12);end.set(new TextEncoder().encode('IEND'),4);
  expect(verifyUpload({mime:'image/png',bytes:100},{bytes:100,mime:'image/png',prefix:png,suffix:end})).toBe(true);
});
it('refuses issuance once the bounded issuance window ends while retaining quota',async()=>{
 const f=fixture(),original=f.store.reserve;
 f.store.reserve=async(a,c)=>{const accepted=await original(a,c);f.setTime(61_000);return accepted;};
 const result=await reserve(f.app());expect(result.status).toBe(503);expect(f.issue).not.toHaveBeenCalled();
 expect([...f.rows.values()][0].status).toBe('canceled');expect([...f.rows.values()][0].reservedBytes).toBe(MAX_UPLOAD_BYTES);
});
