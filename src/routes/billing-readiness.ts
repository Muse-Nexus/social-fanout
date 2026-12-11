import {timingSafeEqual} from 'node:crypto';
import {Router} from 'express';
import type {CatalogSnapshot} from '../lib/billing-catalog-readiness.js';
/** Uses the existing internal billing authorization; no new credential or public catalog surface. */
export function createBillingReadinessRouter(options:{internalToken?:string;check?:()=>Promise<CatalogSnapshot>}){
 const router=Router();
 router.get('/internal/billing/readiness',async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const header=req.header('authorization')??'';
  const candidate=req.header('x-internal-token')||(header.startsWith('Bearer ')?header.slice(7):'');
  if(candidate.length>1024||(options.internalToken?.length??0)>1024){res.status(401).json({ok:false,error:{code:'internal_authorization_required'}});return;}
  const a=Buffer.from(candidate),b=Buffer.from(options.internalToken??'');
  if(!b.length||a.length!==b.length||!timingSafeEqual(a,b)){res.status(401).json({ok:false,error:{code:'internal_authorization_required'}});return;}
  if(!options.check){res.status(503).json({ok:false,status:'unconfigured'});return;}
  try{const result=await options.check();res.status(result.status==='ready'?200:503).json({ok:result.status==='ready',...result});}
  catch{res.status(503).json({ok:false,status:'degraded'});}
 });return router;
}
