import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createPostEngagementRouter } from '../src/routes/post-engagement.js';
import { createInstagramProvider } from '../src/providers/instagram.js';
import { createThreadsProvider } from '../src/providers/threads.js';
import type { ConnectionsStore } from '../src/lib/connections-store.js';
import type { RuntimeStore } from '../src/lib/runtime-store.js';
import type { ProviderRegistry } from '../src/providers/types.js';
function fixture(provider: Record<string, unknown> = { getPostPermalink: vi.fn().mockResolvedValue('https://www.instagram.com/p/AbC_12/') }) {
  const getJobForApiKey = vi.fn().mockImplementation(async (_id, owner) => owner === 'record-a' ? { id: 'oow2_a', status: 'published', providerPostId: '17900000000000001', provider: 'instagram', accountId: 'conn-a' } : undefined);
  const list = vi.fn().mockResolvedValue([{ id: 'conn-a', status: 'active', provider: 'instagram', updatedAt: 'v1' }]);
  const getCredentials = vi.fn().mockResolvedValue({ accessToken: 'secret-token' });
  const app = express();
  app.use((req, _res, next) => { req.apiKeyFingerprint = 'owner-a'; req.apiKeyRecordId = req.header('test-owner') ?? 'record-a'; next(); });
  app.use(createPostEngagementRouter({
    connectionsStore: { list, getCredentials } as unknown as ConnectionsStore,
    runtimeStore: { getJobForApiKey } as unknown as RuntimeStore,
    providerRegistry: { get: () => provider } as unknown as ProviderRegistry,
  }));
  return { app, provider, getCredentials };
}
describe('receipt-bound native post URL route', () => {
  it('returns the provider permalink for the owned receipt only, uncached', async () => {
    const f = fixture();
    const r = await request(f.app).get('/v1/posts/oow2_a/native-url?postId=attacker');
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toContain('no-store');
    expect(r.body).toEqual({ ok: true, jobId: 'oow2_a', url: 'https://www.instagram.com/p/AbC_12/' });
    expect(f.provider.getPostPermalink).toHaveBeenCalledWith({ postId: '17900000000000001', credentials: { accessToken: 'secret-token' } });
    expect(JSON.stringify(r.body)).not.toContain('secret');
  });
  it('does not read credentials for another key', async () => {
    const f = fixture();
    expect((await request(f.app).get('/v1/posts/oow2_a/native-url').set('test-owner', 'record-b')).status).toBe(404);
    expect(f.getCredentials).not.toHaveBeenCalled();
  });
  it('reports providers without a permalink read as unsupported', async () => {
    const f = fixture({});
    expect((await request(f.app).get('/v1/posts/oow2_a/native-url')).body.error.code).toBe('native_url_not_supported');
  });
  it('does not expose provider failures', async () => {
    const f = fixture({ getPostPermalink: vi.fn().mockRejectedValue(new Error('secret provider payload')) });
    const r = await request(f.app).get('/v1/posts/oow2_a/native-url');
    expect(r.status).toBe(502);
    expect(JSON.stringify(r.body)).not.toContain('secret');
  });
});
describe('provider permalink reads', () => {
  const graph = (body: unknown, status = 200) => vi.fn().mockResolvedValue(Response.json(body, { status }));
  it('reads an Instagram permalink for an exact media id and accepts only instagram.com post URLs', async () => {
    const fetchImpl = graph({ permalink: 'https://www.instagram.com/reel/Sample1Reel0/' });
    const provider = createInstagramProvider({ fetchImpl });
    expect(await provider.getPostPermalink!({ postId: '17900000000000002', credentials: { accessToken: 'tok' } })).toBe('https://www.instagram.com/reel/Sample1Reel0/');
    const url = new URL(String(fetchImpl.mock.calls[0][0]));
    expect(url.host + url.pathname).toBe('graph.instagram.com/v25.0/17900000000000002');
    expect(url.searchParams.get('fields')).toBe('permalink');
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
    await expect(createInstagramProvider({ fetchImpl: graph({ permalink: 'https://evil.example/p/x/' }) }).getPostPermalink!({ postId: '1', credentials: { accessToken: 'tok' } })).rejects.toThrow('native_permalink_unavailable');
    await expect(provider.getPostPermalink!({ postId: '../me', credentials: { accessToken: 'tok' } })).rejects.toThrow('native_permalink_unavailable');
  });
  it('reads a Threads permalink and rejects provider errors', async () => {
    const provider = createThreadsProvider({ fetchImpl: graph({ permalink: 'https://www.threads.com/@musenexus.studio/post/Sample1Post0' }) });
    expect(await provider.getPostPermalink!({ postId: '17900000000000003', credentials: { accessToken: 'tok' } })).toBe('https://www.threads.com/@musenexus.studio/post/Sample1Post0');
    await expect(createThreadsProvider({ fetchImpl: graph({ error: { message: 'private' } }, 400) }).getPostPermalink!({ postId: '1', credentials: { accessToken: 'tok' } })).rejects.toThrow('native_permalink_unavailable');
  });
});
