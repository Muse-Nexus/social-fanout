import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createFeedbackRouter } from '../src/routes/feedback.js';
const id = '99999999-9999-4999-8999-999999999999';
const payload = { id, category: 'bug', message: 'Synthetic feedback route test' };
function fixture(result: unknown = 'saved', status = 200) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(result), { status }));
  const resolveUserId = vi.fn(async (token: string) => token === 'session' ? '11111111-1111-4111-8111-111111111111' : undefined);
  const app = express().use(express.json()).use(createFeedbackRouter({ publicOrigin: 'https://socialfanout.com', resolveUserId,
    supabaseUrl: 'https://fixture.invalid', serviceRoleKey: 'server-only-fixture', fetchImpl }));
  const post = (body: object = payload, token = 'session', origin = 'https://socialfanout.com') => request(app).post('/v1/feedback').set('Origin', origin).set('Authorization', `Bearer ${token}`).send(body);
  return { fetchImpl, resolveUserId, post };
}
describe('private product feedback', () => {
  it('persists explicit fields and confirms matching receipt only', async () => {
    const f = fixture(); const r = await f.post({ ...payload, contactEmail: 'tester@example.com', page: 'setup' });
    expect(r.status).toBe(201); expect(r.body).toEqual({ ok: true, id });
    const init = f.fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init[1].body))).toEqual({p_id: id, p_owner: '11111111-1111-4111-8111-111111111111', p_category:'bug',p_message:payload.message,p_contact_email:'tester@example.com',p_page:'setup'});
    expect(r.text).not.toContain('server-only');
  });
  it('rejects cross-origin before authenticating', async () => { const f = fixture(); expect((await f.post(payload,'session','https://attacker.invalid')).status).toBe(403); expect(f.resolveUserId).not.toHaveBeenCalled(); });
  it('requires verified browser session', async () => { const f = fixture(); expect((await f.post(payload,'invalid')).status).toBe(401); expect(f.fetchImpl).not.toHaveBeenCalled(); });
  it.each([{...payload, message:''}, {...payload,message:'x'.repeat(4001)}, {...payload,category:'unexpected'}, {...payload,category:['bug']}, {...payload,page:'/dashboard?key=secret'}, {...payload,owner:'forged'}, {...payload,contactEmail:'not-email'}, {...payload,id:'bad'}, {...payload,screenshot:'private'}])('rejects invalid and unsolicited data %o', async body => {const f=fixture();expect((await f.post(body)).status).toBe(400);expect(f.fetchImpl).not.toHaveBeenCalled();});
  it.each([['rate_limited',429],['conflict',409],['unknown',503]] as const)('handles store response %s honestly',async(value,code)=>{expect((await fixture(value).post()).status).toBe(code);});
  it('never confirms failed persistence',async()=>{expect((await fixture('saved',500).post()).status).toBe(503);});
  it('fails closed when store unavailable',async()=>{const app=express().use(express.json()).use(createFeedbackRouter({publicOrigin:'https://socialfanout.com',resolveUserId:async()=> 'owner'}));expect((await request(app).post('/v1/feedback').set('Origin','https://socialfanout.com').set('Authorization','Bearer session').send(payload)).status).toBe(503);});
  it('rejects repeated IP floods before store access',async()=>{const f=fixture();for(let i=0;i<10;i++)await f.post();expect((await f.post()).status).toBe(429);expect(f.fetchImpl).toHaveBeenCalledTimes(10);});
});
describe('feedback privacy and durability guardrails',()=>{
  const sql=readFileSync('supabase/migrations/20261101082251_product_feedback.sql','utf8');
  const js=readFileSync('public/feedback.js','utf8');
  it('locks per owner before checking limit and inserts',()=>{expect(sql.indexOf('pg_advisory_xact_lock')).toBeLessThan(sql.indexOf('select count(*)'));expect(sql).toContain(">= 5");expect(sql).toContain('enable row level security');expect(sql).toContain('from public, anon, authenticated');expect(sql).not.toContain('create policy');});
  it('requires same owner and same content for replay',()=>{expect(sql).toContain('existing.owner_user_id = p_owner');expect(sql).toContain('existing.message = p_message');expect(sql).toContain("return 'conflict'");});
  it('uses modal focus containment, dismissal and explicit optional section',()=>{expect(js).toContain('dialog.showModal()');expect(js).toContain("addEventListener('cancel'");expect(js).toContain('previousFocus.focus()');expect(js).toContain('includePage.checked');expect(js).not.toContain('location.href');expect(js).not.toContain('localStorage.setItem');});
});

describe('feedback narrow layout and cache coherence',()=>{
 it('reserves a normal-flow header-adjacent row, not another floating corner',()=>{const js=readFileSync('public/feedback.js','utf8'),css=readFileSync('public/feedback.css','utf8');expect(js).toContain("appHeader.insertAdjacentElement('afterend', triggerSlot)");expect(js).toContain('triggerSlot.append(trigger)');expect(css).toContain('.sf-feedback-tab{position:static;inset:auto;');expect(css).not.toContain('bottom:90px');expect(css).toContain('min-height:44px');});
 it('versions changed feedback assets on guest and authenticated surfaces',()=>{for(const path of ['public/setup.html','src/dashboard/ui.html']){const html=readFileSync(path,'utf8');expect(html).toContain('/feedback.css?v=20261101-layout-2');expect(html).toContain('/feedback.js?v=20261101-layout-2');}});
});
