/** Transient Page engagement. Never persist or log provider response bodies. */
export type LinkedInActor = { urn: string; name?: string; headline?: string };
export type LinkedInEngagement = {
  postUrn: string;
  fetchedAt: string;
  comments: Array<{ id: string; actor: LinkedInActor; text: string }>;
  reactions: Array<{ actor: LinkedInActor; type: string }>;
  truncated: boolean;
};
const PROFILE_LOOKUP_CONCURRENCY = 5;
export class LinkedInEngagementError extends Error {
  constructor(readonly code: string) { super(code); }
}
const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const string = (v: unknown, max = 2000): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined;
function actor(value: unknown, decoration: unknown): LinkedInActor | undefined {
  if (typeof value !== 'string' || !/^urn:li:(person|organization|organizationBrand):[A-Za-z0-9_-]+$/.test(value)) return;
  const d = object(decoration);
  const name = [string(d.localizedFirstName, 200), string(d.localizedLastName, 200)].filter(Boolean).join(' ') || string(d.localizedName, 400);
  const headline = string(d.localizedHeadline, 500);
  return { urn: value, ...(name ? { name } : {}), ...(headline ? { headline } : {}) };
}
export async function readLinkedInEngagement(input: {
  credentials: Record<string, unknown>;
  postUrn: string;
  apiVersion: string;
  fetchImpl?: typeof fetch;
}): Promise<LinkedInEngagement> {
  const c = input.credentials;
  const organizationUrn = c.organizationUrn ?? object(c.organization).urn;
  if (typeof organizationUrn !== 'string' || !/^urn:li:organization(?:Brand)?:\d+$/.test(organizationUrn)) throw new LinkedInEngagementError('page_connection_required');
  if (!/^urn:li:(share|ugcPost):\d+$/.test(input.postUrn)) throw new LinkedInEngagementError('invalid_post_receipt');
  const scopes = new Set(typeof c.scope === 'string' ? c.scope.split(/[\s,]+/) : []);
  if (!scopes.has('r_organization_social') || !scopes.has('r_organization_social_feed')) throw new LinkedInEngagementError('linkedin_read_consent_required');
  if (typeof c.accessToken !== 'string' || !c.accessToken) throw new LinkedInEngagementError('linkedin_reconnect_required');
  if (!/^20\d{4}$/.test(input.apiVersion)) throw new LinkedInEngagementError('invalid_api_version');
  const fetchImpl = input.fetchImpl ?? fetch;
  async function get(path: string): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchImpl(`https://api.linkedin.com/rest/${path}`, {
        headers: { Authorization: `Bearer ${c.accessToken}`, 'Linkedin-Version': input.apiVersion, 'X-Restli-Protocol-Version': '2.0.0' },
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
      });
    } catch { throw new LinkedInEngagementError('linkedin_read_unavailable'); }
    if (!response.ok) throw new LinkedInEngagementError(response.status === 401 ? 'linkedin_reconnect_required' : response.status === 403 ? 'linkedin_read_not_authorized' : 'linkedin_read_unavailable');
    try {
      const body = await response.text();
      if (body.length > 1_000_000) throw new Error('oversize');
      return object(JSON.parse(body));
    } catch { throw new LinkedInEngagementError('linkedin_response_invalid'); }
  }
  const urn = encodeURIComponent(input.postUrn);
  const post = await get(`posts/${urn}`);
  if (post.author !== organizationUrn) throw new LinkedInEngagementError('linkedin_post_owner_mismatch');
  const comments = await get(`socialActions/${urn}/comments?start=0&count=25`);
  const reactions = await get(`reactions/(entity:${urn})?q=entity&sort=(value:REVERSE_CHRONOLOGICAL)&start=0&count=25`);
  if (!Array.isArray(comments.elements) || !Array.isArray(reactions.elements)) throw new LinkedInEngagementError('linkedin_response_invalid');
  const commentRows = comments.elements;
  const reactionRows = reactions.elements;
  const commentList = commentRows.slice(0, 25).flatMap(value => {
    const row = object(value), who = actor(row.actor, row['actor~']);
    const id = string(row.id, 200), text = string(object(row.message).text, 10000) ?? '';
    if (!who || !id || typeof object(row.message).text !== 'string') throw new LinkedInEngagementError('linkedin_response_invalid');
    return [{ id, actor: who, text }];
  });
  const reactionList = reactionRows.slice(0, 25).flatMap(value => {
    const row = object(value), created = object(row.created);
    const who = actor(row.actor ?? created.actor, row['actor~'] ?? created['actor~']);
    const type = string(row.reactionType, 40);
    if (!who || !type) throw new LinkedInEngagementError('linkedin_response_invalid');
    return [{ actor: who, type }];
  });
  // Comments and reactions carry only person URNs, so look each member up once
  // (People API) to show the Page admin a name and headline. A refused or
  // failed lookup leaves that member as a URN rather than failing the read.
  const known = new Map<string, LinkedInActor>();
  for (const { actor: who } of [...commentList, ...reactionList]) if (who.name) known.set(who.urn, who);
  const pending = [...new Set([...commentList, ...reactionList].map(row => row.actor.urn))]
    .filter(urn => urn.startsWith('urn:li:person:') && !known.has(urn));
  for (let start = 0; start < pending.length; start += PROFILE_LOOKUP_CONCURRENCY) {
    await Promise.all(pending.slice(start, start + PROFILE_LOOKUP_CONCURRENCY).map(async urn => {
      try {
        const named = actor(urn, await get(`people/(id:${urn.slice('urn:li:person:'.length)})`));
        if (named?.name) known.set(urn, named);
      } catch (error) {
        console.warn(JSON.stringify({ event: 'linkedin_profile_lookup_failed', code: error instanceof LinkedInEngagementError ? error.code : 'linkedin_read_unavailable' }));
      }
    }));
  }
  const withProfile = (who: LinkedInActor): LinkedInActor => known.get(who.urn) ?? who;
  return {
    postUrn: input.postUrn, fetchedAt: new Date().toISOString(),
    comments: commentList.map(row => ({ ...row, actor: withProfile(row.actor) })),
    reactions: reactionList.map(row => ({ ...row, actor: withProfile(row.actor) })),
    truncated: [comments, reactions].some(page => Number(object(page.paging).total) > 25 || (Array.isArray(page.elements) && page.elements.length >= 25)),
  };
}
