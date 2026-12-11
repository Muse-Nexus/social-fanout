import { Router, type Request, type Response } from 'express';
import type { ConnectionsStore } from '../lib/connections-store.js';
import type { RuntimeStore } from '../lib/runtime-store.js';
import { LinkedInEngagementError } from '../lib/linkedin-engagement.js';
import type { ProviderRegistry } from '../providers/types.js';

type Options = {
  connectionsStore: ConnectionsStore;
  runtimeStore: RuntimeStore;
  providerRegistry: ProviderRegistry;
};

/** Exact selected-key job and its still-active connection; never a caller-supplied native post or Page. */
async function ownedReceipt(options: Options, request: Request, response: Response) {
  response.set({ 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache', Expires: '0' });
  const fail = (status: number, code: string) => { response.status(status).json({ ok: false, error: { code } }); return undefined; };
  const owner = request.apiKeyFingerprint, key = request.apiKeyRecordId;
  if (!owner || !key) return fail(401, 'stored_api_key_required');
  const job = await options.runtimeStore.getJobForApiKey?.(String(request.params.jobId), key);
  if (!job || job.status !== 'published' || !job.providerPostId) return fail(404, 'published_post_not_found');
  const connectionId = job.originalRequest?.connectionId ?? job.accountId;
  const connection = (await options.connectionsStore.list(owner)).find(c => c.id === connectionId && c.status === 'active' && c.provider === job.provider);
  if (!connection) return fail(404, 'post_connection_not_found');
  const stillOwned = async () => (await options.connectionsStore.list(owner)).some(c => c.id === connection.id && c.provider === connection.provider && c.status === 'active' && c.updatedAt === connection.updatedAt);
  return { job, connection, stillOwned, fail };
}

/** Receipt-bound reads only: never accept a caller-supplied native post or Page. */
export function createPostEngagementRouter(options: Options): Router {
  const router = Router();
  router.get('/v1/posts/:jobId/engagement', async (request, response) => {
    const fail = (status: number, code: string) => response.status(status).json({ ok: false, error: { code } });
    try {
      const owned = await ownedReceipt(options, request, response);
      if (!owned) return;
      const { job, connection, stillOwned } = owned;
      const provider = options.providerRegistry.get(connection.provider);
      if (!provider?.getPostEngagement) { fail(422, 'post_engagement_not_supported'); return; }
      const credentials = await options.connectionsStore.getCredentials(connection.id);
      if (!credentials || !await stillOwned()) { fail(409, 'connection_changed'); return; }
      const engagement = await provider.getPostEngagement({ postUrn: job.providerPostId!, credentials });
      // A disconnect/reconnect/reassignment while reading invalidates this response.
      if (!await stillOwned()) { fail(409, 'connection_changed'); return; }
      response.json({ ok: true, jobId: job.id, engagement });
    } catch (error) {
      // Provider payloads and identity-bearing errors must not reach logs or callers.
      if (error instanceof LinkedInEngagementError) {
        fail(error.code === 'linkedin_read_consent_required' ? 409 : 502, error.code);
      } else fail(502, 'post_engagement_unavailable');
    }
  });
  router.get('/v1/posts/:jobId/native-url', async (request, response) => {
    const fail = (status: number, code: string) => response.status(status).json({ ok: false, error: { code } });
    try {
      const owned = await ownedReceipt(options, request, response);
      if (!owned) return;
      const { job, connection, stillOwned } = owned;
      const provider = options.providerRegistry.get(connection.provider);
      if (!provider?.getPostPermalink) { fail(422, 'native_url_not_supported'); return; }
      const credentials = await options.connectionsStore.getCredentials(connection.id);
      if (!credentials || !await stillOwned()) { fail(409, 'connection_changed'); return; }
      const url = await provider.getPostPermalink({ postId: job.providerPostId!, credentials });
      if (!await stillOwned()) { fail(409, 'connection_changed'); return; }
      response.json({ ok: true, jobId: job.id, url });
    } catch {
      // The provider message and token never reach logs or callers.
      fail(502, 'native_url_unavailable');
    }
  });
  return router;
}
