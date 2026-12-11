const LINKEDIN_PROVIDERS = new Set(["linkedin", "linkedin-pages"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type StrictLinkedInWorkspaceRelease = ReadonlyArray<{ tenantId: string; apiKeyRecordId: string }>;

/** Server configuration; malformed, duplicate or wildcard pairs deny all. */
export function parseStrictLinkedInWorkspaces(raw: string | undefined): StrictLinkedInWorkspaceRelease {
  try {
    if (!raw || raw.length > 22000) return [];
    const pairs = JSON.parse(raw);
    if (!Array.isArray(pairs) || pairs.length > 100 || pairs.some(p => !p || Array.isArray(p) ||
      Object.keys(p).sort().join(",") !== "apiKeyRecordId,tenantId" ||
      typeof p.tenantId !== "string" || !UUID.test(p.tenantId) ||
      typeof p.apiKeyRecordId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(p.apiKeyRecordId)) ||
      new Set(pairs.map(p => `${p.tenantId}:${p.apiKeyRecordId}`)).size !== pairs.length) return [];
    return pairs;
  } catch { return []; }
}
export function strictLinkedInOwner(pairs: StrictLinkedInWorkspaceRelease | undefined, owner: string | undefined, tenantId: string | undefined): boolean {
  return !!owner && !!tenantId && pairs?.some(p => p.tenantId === tenantId && p.apiKeyRecordId === owner) === true;
}
export function strictLinkedInProvider(provider: string): boolean {
  return LINKEDIN_PROVIDERS.has(provider);
}
export function strictLinkedInRequest(pairs: StrictLinkedInWorkspaceRelease | undefined, owner: string,
  body: Record<string, unknown>, tenantId: string | undefined, provider?: string): boolean {
  const target = body.reviewedTarget as { kind?: unknown } | undefined;
  return strictLinkedInOwner(pairs, owner, tenantId) && body.platform === "linkedin" &&
    (body.scheduledAt === undefined || body.scheduledAt === null) &&
    !!target && typeof target.kind === "string" && ["member", "organization"].includes(target.kind) &&
    (provider === undefined || strictLinkedInProvider(provider));
}
