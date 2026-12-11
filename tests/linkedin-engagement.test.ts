import { describe, expect, it, vi } from 'vitest';
import { readLinkedInEngagement } from '../src/lib/linkedin-engagement.js';
const credentials = { organizationUrn: 'urn:li:organization:42', accessToken: 'secret', scope: 'r_organization_social r_organization_social_feed' };
const input = { credentials, postUrn: 'urn:li:share:123', apiVersion: '202610' };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
describe('transient LinkedIn Page engagement', () => {
  it('returns only normalized authorized fields without credentials or raw payloads', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(response({ author: credentials.organizationUrn }))
      .mockResolvedValueOnce(response({ elements: [{ id: '1', actor: 'urn:li:person:abc', 'actor~': { localizedFirstName: 'Test', localizedLastName: 'Member', email: 'omit@example.test' }, message: { text: '<script>untrusted</script>' }, secret: 'omit' }] }))
      .mockResolvedValueOnce(response({ elements: [{ created: { actor: 'urn:li:person:abc' }, reactionType: 'LIKE' }] }));
    const result = await readLinkedInEngagement({ ...input, fetchImpl });
    expect(result.comments[0]).toEqual({ id: '1', actor: { urn: 'urn:li:person:abc', name: 'Test Member' }, text: '<script>untrusted</script>' });
    expect(result.reactions[0]).toEqual({ actor: { urn: 'urn:li:person:abc', name: 'Test Member' }, type: 'LIKE' });
    expect(JSON.stringify(result)).not.toMatch(/secret|email|omit/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const [, options] of fetchImpl.mock.calls) expect(options).toMatchObject({ cache: 'no-store', redirect: 'error' });
    expect(fetchImpl.mock.calls.map(c => c[0]).join(' ')).not.toContain('ids=List');
  });
  it('does not fetch without both authorized read scopes', async () => {
    const fetchImpl = vi.fn();
    await expect(readLinkedInEngagement({ ...input, credentials: { ...credentials, scope: 'w_organization_social' }, fetchImpl })).rejects.toMatchObject({ code: 'linkedin_read_consent_required' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('rejects a different native author before reading engagement', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response({ author: 'urn:li:organization:99' }));
    await expect(readLinkedInEngagement({ ...input, fetchImpl })).rejects.toMatchObject({ code: 'linkedin_post_owner_mismatch' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it.each(['https://attacker.example', 'urn:li:share:1/../../me', 'urn:li:person:abc'])('rejects arbitrary target %s', async postUrn => {
    const fetchImpl = vi.fn();
    await expect(readLinkedInEngagement({ ...input, postUrn, fetchImpl })).rejects.toMatchObject({ code: 'invalid_post_receipt' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('never exposes provider body or network error secrets', async () => {
    for (const fetchImpl of [vi.fn().mockResolvedValue(response({ message: 'secret' }, 403)), vi.fn().mockRejectedValue(new Error('secret'))]) {
      await expect(readLinkedInEngagement({ ...input, fetchImpl })).rejects.not.toThrow('secret');
    }
  });
  it('does not fabricate absent member profile details when the lookup is refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn().mockResolvedValueOnce(response({ author: credentials.organizationUrn }))
      .mockResolvedValueOnce(response({ elements: [{ id: '1', actor: 'urn:li:person:abc', message: { text: 'Comment' } }] }))
      .mockResolvedValueOnce(response({ elements: [] }))
      .mockResolvedValueOnce(response({ message: 'secret' }, 403));
    expect((await readLinkedInEngagement({ ...input, fetchImpl })).comments[0]?.actor).toEqual({ urn: 'urn:li:person:abc' });
    expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'linkedin_profile_lookup_failed', code: 'linkedin_read_not_authorized' }));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|abc/);
    warn.mockRestore();
  });
  it('looks up each undecorated member once and returns only name and headline', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(response({ author: credentials.organizationUrn }))
      .mockResolvedValueOnce(response({ elements: [{ id: '1', actor: 'urn:li:person:abc', message: { text: 'Comment' } }, { id: '2', actor: 'urn:li:organization:7', message: { text: 'Page reply' } }] }))
      .mockResolvedValueOnce(response({ elements: [{ created: { actor: 'urn:li:person:abc' }, reactionType: 'LIKE' }] }))
      .mockResolvedValueOnce(response({ id: 'abc', localizedFirstName: 'Test', localizedLastName: 'Member', localizedHeadline: 'Founder', vanityName: 'omit-vanity', emailAddress: 'omit@example.test' }));
    const result = await readLinkedInEngagement({ ...input, fetchImpl });
    const member = { urn: 'urn:li:person:abc', name: 'Test Member', headline: 'Founder' };
    expect(result.comments.map(c => c.actor)).toEqual([member, { urn: 'urn:li:organization:7' }]);
    expect(result.reactions[0]?.actor).toEqual(member);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl.mock.calls[3]?.[0]).toBe('https://api.linkedin.com/rest/people/(id:abc)');
    expect(fetchImpl.mock.calls[3]?.[1]).toMatchObject({ cache: 'no-store', redirect: 'error' });
    expect(JSON.stringify(result)).not.toMatch(/omit|secret/);
  });
});
it('rejects malformed successful provider responses instead of inventing empty results', async () => {
  for (const malformed of [{}, { elements: null }, { elements: [{ unexpected: 'data' }] }]) {
    const fetchImpl = vi.fn().mockResolvedValueOnce(response({ author: credentials.organizationUrn }))
      .mockResolvedValueOnce(response(malformed)).mockResolvedValueOnce(response({ elements: [] }));
    await expect(readLinkedInEngagement({ ...input, fetchImpl })).rejects.toMatchObject({ code: 'linkedin_response_invalid' });
  }
});

it('wires transient engagement only for the Page provider with the current default version', async () => {
  const { createLinkedInProvider } = await import('../src/providers/linkedin.js');
  const fetchImpl = vi.fn().mockResolvedValueOnce(response({ author: credentials.organizationUrn }))
    .mockResolvedValueOnce(response({ elements: [] })).mockResolvedValueOnce(response({ elements: [] }));
  const page = createLinkedInProvider({ id: 'linkedin-pages', fetchImpl });
  expect(page.descriptor.capabilities.supportsPostEngagement).toBe(true);
  await page.getPostEngagement!({ postUrn: input.postUrn, credentials });
  expect(fetchImpl.mock.calls[0]?.[1]?.headers['Linkedin-Version']).toBe('202610');
  const member = createLinkedInProvider({});
  expect(member.getPostEngagement).toBeUndefined();
  expect(member.descriptor.capabilities.supportsPostEngagement).toBe(false);
});

it('accepts the comma-delimited scopes returned by LinkedIn without granting absent scopes', async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(response({ author: credentials.organizationUrn }))
    .mockResolvedValueOnce(response({ elements: [] })).mockResolvedValueOnce(response({ elements: [] }));
  await expect(readLinkedInEngagement({ ...input, credentials: { ...credentials, scope: 'rw_organization_admin,r_organization_social,r_organization_social_feed' }, fetchImpl })).resolves.toMatchObject({ comments: [], reactions: [] });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  await expect(readLinkedInEngagement({ ...input, credentials: { ...credentials, scope: 'rw_organization_admin,w_organization_social' }, fetchImpl })).rejects.toMatchObject({ code: 'linkedin_read_consent_required' });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});
