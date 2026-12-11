import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createPostEngagementRouter } from '../src/routes/post-engagement.js';
import type { ConnectionsStore } from '../src/lib/connections-store.js';
import type { RuntimeStore } from '../src/lib/runtime-store.js';
import type { ProviderRegistry } from '../src/providers/types.js';
function fixture() {
  const getPostEngagement = vi.fn().mockResolvedValue({ comments: [], reactions: [] });
  const getJobForApiKey = vi.fn().mockImplementation(async (_id, owner) => owner === 'record-a' ? { id: 'job-a', status: 'published', providerPostId: 'urn:li:share:123', provider: 'linkedin-pages', accountId: 'conn-a' } : undefined);
  const list = vi.fn().mockResolvedValue([{ id: 'conn-a', status: 'active', provider: 'linkedin-pages', updatedAt: 'v1' }]);
  const getCredentials = vi.fn().mockResolvedValue({ accessToken: 'secret' });
  const app = express();
  app.use((req, _res, next) => { req.apiKeyFingerprint = 'owner-a'; req.apiKeyRecordId = req.header('test-owner') ?? 'record-a'; next(); });
  app.use(createPostEngagementRouter({
    connectionsStore: { list, getCredentials } as unknown as ConnectionsStore,
    runtimeStore: { getJobForApiKey } as unknown as RuntimeStore,
    providerRegistry: { get: () => ({ getPostEngagement }) } as unknown as ProviderRegistry,
  }));
  return { app, getPostEngagement, getJobForApiKey, list, getCredentials };
}
describe('receipt-bound transient engagement route', () => {
  it('uses only the owned receipt and disables caching', async () => {
    const f = fixture();
    const r = await request(f.app).get('/v1/posts/job-a/engagement?postUrn=attacker');
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toContain('no-store');
    expect(f.getPostEngagement).toHaveBeenCalledWith({ postUrn: 'urn:li:share:123', credentials: { accessToken: 'secret' } });
    expect(JSON.stringify(r.body)).not.toContain('secret');
  });
  it('does not resolve credentials for another customer job', async () => {
    const f = fixture();
    expect((await request(f.app).get('/v1/posts/job-a/engagement').set('test-owner', 'record-b')).status).toBe(404);
    expect(f.getCredentials).not.toHaveBeenCalled();
    expect(f.getPostEngagement).not.toHaveBeenCalled();
  });
  it('rejects a reassigned connection before provider read', async () => {
    const f = fixture();
    f.list.mockResolvedValueOnce([{ id: 'conn-a', status: 'active', provider: 'linkedin-pages', updatedAt: 'v1' }]).mockResolvedValue([]);
    expect((await request(f.app).get('/v1/posts/job-a/engagement')).status).toBe(409);
    expect(f.getPostEngagement).not.toHaveBeenCalled();
  });
  it('discards data if disconnect occurs during read', async () => {
    const f = fixture();
    f.getPostEngagement.mockImplementation(async () => { f.list.mockResolvedValue([]); return { comments: [{ text: 'private' }] }; });
    const r = await request(f.app).get('/v1/posts/job-a/engagement');
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).not.toContain('private');
  });
  it('does not expose unexpected provider errors', async () => {
    const f = fixture();
    f.getPostEngagement.mockRejectedValue(new Error('secret provider payload'));
    const r = await request(f.app).get('/v1/posts/job-a/engagement');
    expect(r.status).toBe(502);
    expect(JSON.stringify(r.body)).not.toContain('secret');
  });
});
