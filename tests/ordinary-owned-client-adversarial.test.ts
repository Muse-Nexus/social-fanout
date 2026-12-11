import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { callOwnedMcpTool } from '../src/mcp/ordinary-owned.js';
import { createMcpPreflightReceiptManager } from '../src/mcp/preflight-receipt.js';
import { createMemoryMcpPublishClaimStore } from '../src/lib/mcp-publish-claim-store.js';
import type { VerifiedMcpPrincipal } from '../src/mcp/remote.js';
const connection = '11111111-1111-4111-8111-111111111111';
const asset = '22222222-2222-4222-8222-222222222222';
const body = { provider: 'meta', platform: 'facebook', accountId: connection, connectionId: connection, pageId: '123', text: 'Synthetic', mediaAssetIds: [asset], mediaUrls: [] };
function uiFixture() {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  const context: Record<string, any> = { crypto: webcrypto, TextEncoder, localStorage: storage };
  runInNewContext(readFileSync('public/ordinary-owned-media-ui.js', 'utf8'), context);
  return { ui: context.SFOwnedMedia, storage };
}
it('ordinary-owned client rejects same-asset Page/connection changes after unknown and never posts on reload', async () => {
  const f = uiFixture(), request = vi.fn().mockRejectedValue(Error('Synthetic unavailable'));
  await f.ui.send({ scope: 'synthetic-key', body, request });
  for (const patch of [{ pageId: '999' }, { connectionId: asset, accountId: asset }]) await expect(f.ui.send({ scope: 'synthetic-key', body: { ...body, ...patch }, request })).rejects.toThrow();
  const reloaded = uiFixture();
  await reloaded.ui.send({ scope: 'synthetic-key', body, request, storage: f.storage });
  expect(request.mock.calls.filter(c => c[1]?.method === 'POST')).toHaveLength(1);
  expect(request.mock.calls.at(-1)?.[0]).toBe('/v1/owned-media/command-status');
});
it('ordinary-owned client key switch during async preparation never calls HTTP', async () => {
  const f = uiFixture(), request = vi.fn(); let current = true;
  const work = f.ui.send({ scope: 'old-key', body, request, isCurrent: () => current });
  current = false;
  await expect(work).rejects.toThrow('Publishing key changed');
  expect(request).not.toHaveBeenCalled();
});
it('ordinary-owned MCP confirmation binds owner, client, key, Page and asset before durable claim', async () => {
  const principal: VerifiedMcpPrincipal = { userId: connection, clientId: 'client-one', apiKeyId: 'key-one', apiKeyFingerprint: 'a'.repeat(64), source: 'openai', productSurface: 'chatgpt', expiresAt: 2000000000, scopes: ['openid'] };
  const args = { connectionId: connection, pageId: '123', assetId: asset, text: 'Synthetic', dryRun: true };
  const request = vi.fn(async (path: string) => Response.json(path.endsWith('/config') ? { available: true, protocol: 'ordinary-owned-v1' } : { asset: { status: 'verified' } }));
  const claims = createMemoryMcpPublishClaimStore(), claim = vi.spyOn(claims, 'claim');
  const options = { principal, request, claims, receipts: createMcpPreflightReceiptManager({ secret: 'synthetic-independent-test-secret' }) };
  const preview = await callOwnedMcpTool('fanout_publish_owned_media', args, options);
  const confirmationToken = JSON.parse((preview.content[0] as { text: string }).text).confirmationToken;
  for (const changed of [{ ...principal, userId: asset }, { ...principal, clientId: 'client-two' }, { ...principal, apiKeyId: 'key-two' }]) {
    expect((await callOwnedMcpTool('fanout_publish_owned_media', { ...args, dryRun: false, confirmationToken }, { ...options, principal: changed })).isError).toBe(true);
  }
  for (const patch of [{ pageId: '999' }, { assetId: connection }]) expect((await callOwnedMcpTool('fanout_publish_owned_media', { ...args, ...patch, dryRun: false, confirmationToken }, options)).isError).toBe(true);
  expect(claim).not.toHaveBeenCalled();
  expect(request.mock.calls.some(c => c[0] === '/v1/publish')).toBe(false);
});
