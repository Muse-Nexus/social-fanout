import type { OwnedCredentialRefreshCapture } from '../lib/connections-store.js';

type ThreadsGrant = { userId: string; appId: string; scopes: string[] };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Shared bounded, strict-UTF8 parser for owned token exchange and proof. */
export async function readOwnedRefreshResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  if (!response.ok || !response.body) { await response.body?.cancel(); throw Error('credential_refresh_response'); }
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 16384) throw Error('credential_refresh_response');
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks)));
}

/** Provider response, not OAuth request parameters or a client supplied flag.
 * See Meta Threads troubleshooting/debug-access-token. Never persist this
 * diagnostic response (which may contain credential material).
 */
export async function inspectThreadsRefreshGrant(
  accessToken: string, fetchImpl: typeof fetch, signal: AbortSignal,
): Promise<ThreadsGrant | undefined> {
  try {
    const url = new URL('https://graph.threads.net/debug_token');
    url.searchParams.set('input_token', accessToken);
    const response = await fetchImpl(url.toString(), {redirect:'error',signal,headers:{Authorization:`Bearer ${accessToken}`}});
    if (!response.ok || !response.body) { await response.body?.cancel(); return undefined; }
    const body = await readOwnedRefreshResponse(response, signal);
    const data = record(body) && record(body.data) ? body.data : undefined;
    if (!data || data.is_valid !== true || typeof data.user_id !== 'string' || !data.user_id ||
        typeof data.app_id !== 'string' || !data.app_id || !Array.isArray(data.scopes) ||
        !data.scopes.every((s): s is string => typeof s === 'string' && s.length > 0)) return undefined;
    // This existing OAuth lane requests exactly these two permissions. A new,
    // reduced or unknown permission set is not a routine-refresh exception.
    const scopes = [...new Set(data.scopes)].sort();
    if (scopes.join(',') !== 'threads_basic,threads_content_publish') return undefined;
    return {userId:data.user_id,appId:data.app_id,scopes};
  } catch { return undefined; }
}

export function sameThreadsRefreshGrant(
  capture: OwnedCredentialRefreshCapture, before: ThreadsGrant | undefined, after: ThreadsGrant | undefined,
): boolean {
  const credentials = capture.expectedCredentials;
  const user = record(credentials.user) ? credentials.user : undefined;
  return capture.provider === 'threads' && !!before && !!after &&
    before.userId === credentials.userId && (!user?.id || user.id === before.userId) &&
    before.userId === after.userId && before.appId === after.appId &&
    before.scopes.join(',') === after.scopes.join(',');
}
