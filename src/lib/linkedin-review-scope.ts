/** Private, owner-bound context for explicitly requested Page read-consent upgrade. */
export const LINKEDIN_REVIEW_USE_CASE = 'engagement-review';
export const LINKEDIN_REVIEW_READ_SCOPES = ['r_organization_social','r_organization_social_feed'] as const;
const SCOPES=new Set(['rw_organization_admin','r_organization_admin','w_organization_social','r_organization_social','r_organization_social_feed','w_organization_social_feed','w_member_social','w_member_social_feed','r_basicprofile','r_organization_followers','r_1st_connections_size','r_member_postAnalytics','r_member_profileAnalytics']);
export type LinkedInReviewBinding = {
  connectionId: string; connectionVersion: string; organizationId: string;
  apiKeyRecordId: string; ownerUserId: string; existingScopes: string[];
};
export function validLinkedInReviewBinding(value: unknown): value is LinkedInReviewBinding {
  if(!value || typeof value!=='object')return false;
  const r=value as LinkedInReviewBinding;
  return typeof r.connectionId==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(r.connectionId)
    && typeof r.ownerUserId==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(r.ownerUserId)
    && typeof r.apiKeyRecordId==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(r.apiKeyRecordId)
    && typeof r.organizationId==='string' && /^\d{1,30}$/.test(r.organizationId)
    && typeof r.connectionVersion==='string' && r.connectionVersion.length<=40 && Number.isFinite(Date.parse(r.connectionVersion))
    && Array.isArray(r.existingScopes) && r.existingScopes.length>0 && r.existingScopes.length<=16
    && r.existingScopes.every(s=>typeof s==='string'&&SCOPES.has(s))
    && r.existingScopes.includes('w_organization_social')
    && (r.existingScopes.includes('rw_organization_admin')||r.existingScopes.includes('r_organization_admin'));
}
export function linkedInReviewScopes(binding: LinkedInReviewBinding): string[] {
  if(!validLinkedInReviewBinding(binding))throw new Error('LinkedIn Page review binding is invalid.');
  return [...new Set([...binding.existingScopes,...LINKEDIN_REVIEW_READ_SCOPES])];
}
