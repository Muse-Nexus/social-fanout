import {Router} from 'express';
import type {OrdinaryTextCommentFeature} from '../lib/ordinary-text-comment.js';
import {ordinaryOwnedActor} from './ordinary-owned-media.js';
/** Dedicated additive intake. Never falls back to generic publishing after ambiguity. */
export function createOrdinaryTextCommentRouter(feature?:OrdinaryTextCommentFeature){
 const router=Router();router.use('/v1/publish/strict-comment',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
 router.get('/v1/publish/strict-comment/capabilities',async(req,res)=>{const actor=ordinaryOwnedActor(req);if(!actor||!feature){res.json({available:false});return;}try{res.json(await feature.config(actor));}catch{res.status(503).json({available:false});}});
 router.get('/v1/publish/strict-comment/requests/by-key',async(req,res)=>{const actor=ordinaryOwnedActor(req);if(!actor||!feature){res.status(503).json({error:{code:'text_comment_unavailable'}});return;}try{const value=await feature.status(actor,req.headers['idempotency-key']);res.status(value?200:404).json(value??{error:{code:'text_comment_not_found'}});}catch{res.status(503).json({retryAllowed:false,error:{code:'text_comment_status_unavailable'}});}});
 router.post('/v1/publish/strict-comment',async(req,res)=>{const actor=ordinaryOwnedActor(req);if(!actor||!feature){res.status(503).json({retryAllowed:false,error:{code:'text_comment_unavailable'}});return;}try{res.status(202).json(await feature.execute(actor,req.headers['idempotency-key'],req.body));}catch(error){const code=error instanceof Error?error.message:'';res.status(code==='text_comment_conflict'?409:['text_comment_shape','text_comment_media','text_comment_key'].includes(code)?422:503).json({retryAllowed:false,error:{code:code==='text_comment_conflict'?'text_comment_conflict':'text_comment_unavailable',message:'Keep the original request key. Read its status; never resend an unknown parent or comment.'}});}});
 return router;
}
