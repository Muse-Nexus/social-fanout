import { BUILDER_LIST_PRICE_CENTS, PRO_LIST_PRICE_CENTS } from './billing-promotions.js';
import { X_LINK_PACK_PRICE_CENTS } from './x-usage-store.js';
export type CatalogPlan = 'builder'|'pro'|'x_link_pack';
export type CatalogCheck = {status:'ready'|'mismatch'|'degraded'|'unconfigured';expectedAmount:number;currency:'usd';interval:'month'|null;verifiedMatch:boolean|null;checkedAt:string};
export type CatalogSnapshot = {status:'ready'|'degraded';checks:Record<CatalogPlan,CatalogCheck>};
const EXPECTED = {builder:{amount:BUILDER_LIST_PRICE_CENTS,interval:'month'},pro:{amount:PRO_LIST_PRICE_CENTS,interval:'month'},x_link_pack:{amount:X_LINK_PACK_PRICE_CENTS,interval:null}} as const;
/** Read-only, bounded information output. The selected IDs never leave this closure. */
export function createBillingCatalogReadiness(options:{priceIds:Partial<Record<CatalogPlan,string>>;configured:boolean;livemode:boolean;retrievePrice:(id:string)=>Promise<unknown>;now?:()=>number}){
 const clock=options.now??Date.now;
 const now=()=>{const value=clock();if(!Number.isSafeInteger(value)||value<0||value>8_640_000_000_000_000)throw new Error("billing_readiness_clock_unavailable");return value;};
 let cached:CatalogSnapshot|undefined,expiresAt=0,cachedAt=0,inflight:Promise<CatalogSnapshot>|undefined;
 const lastVerified:Partial<Record<CatalogPlan,boolean>>={};
 async function refresh():Promise<CatalogSnapshot>{
  const checks={} as Record<CatalogPlan,CatalogCheck>;
  await Promise.all((Object.keys(EXPECTED) as CatalogPlan[]).map(async plan=>{
   const expected=EXPECTED[plan],id=options.priceIds[plan];
   const check:CatalogCheck={status:'unconfigured',expectedAmount:expected.amount,currency:'usd',interval:expected.interval,verifiedMatch:lastVerified[plan]??null,checkedAt:new Date(now()).toISOString()};
   if(options.configured&&id&&/^price_[A-Za-z0-9]+$/.test(id)){
    try{
     const result=await options.retrievePrice(id);
     if(!result||typeof result!=='object'||Array.isArray(result))throw Error('unverified');
     const price=result as Record<string,unknown>;
     // Malformed/error responses are not proof of a price mismatch.
     if(price.id!==id||typeof price.active!=='boolean'||typeof price.livemode!=='boolean'||(typeof price.unit_amount!=='number'&&price.unit_amount!==null)||typeof price.currency!=='string')throw Error('unverified');
     const recurrence=price.recurring&&typeof price.recurring==='object'?price.recurring as Record<string,unknown>:null;
     const matches=price.active&&price.livemode===options.livemode&&price.unit_amount===expected.amount&&price.currency==='usd'&&price.billing_scheme==='per_unit'&&price.transform_quantity==null&&
       (expected.interval==='month'?price.type==='recurring'&&recurrence?.interval==='month'&&recurrence.interval_count===1&&recurrence.usage_type==='licensed':price.type==='one_time'&&price.recurring===null);
     check.status=matches?'ready':'mismatch';check.verifiedMatch=matches;lastVerified[plan]=matches;
    }catch{check.status='degraded';}
   }
   checks[plan]=check;
  }));
  const snapshot:CatalogSnapshot={status:Object.values(checks).every(c=>c.status==='ready')?'ready':'degraded',checks};
  cached=snapshot;cachedAt=now();expiresAt=cachedAt+(snapshot.status==='ready'?300_000:30_000);return snapshot;
 }
 return {async check():Promise<CatalogSnapshot>{
  if(cached&&now()>=cachedAt&&now()<expiresAt)return structuredClone(cached);
  inflight??=refresh().finally(()=>{inflight=undefined;});return structuredClone(await inflight);
 }};
}
