/** Server-only release scope for one immediate personal LinkedIn text request. */
export type StrictPublishAcceptance = {
  apiKeyRecordId: string;
  requestKeyHash: string;
  bodyHash: string;
  expiresAt: number;
};
export function parseStrictPublishAcceptance(
  raw: string | undefined,
  now = Date.now(),
): StrictPublishAcceptance | undefined {
  try {
    if (!raw || raw.length > 1000) return;
    const p = JSON.parse(raw);
    if (
      !p ||
      Array.isArray(p) ||
      Object.keys(p).sort().join(",") !==
        "apiKeyRecordId,bodyHash,expiresAt,requestKeyHash"
    )
      return;
    if (
      typeof p.apiKeyRecordId !== "string" ||
      !/^[A-Za-z0-9_-]{1,120}$/.test(p.apiKeyRecordId) ||
      ![p.requestKeyHash, p.bodyHash].every(
        (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
      )
    )
      return;
    const expiresAt =
      typeof p.expiresAt === "string" ? Date.parse(p.expiresAt) : NaN;
    if (
      !Number.isFinite(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 60 * 60 * 1000
    )
      return;
    return { ...p, expiresAt };
  } catch {
    return;
  }
}
export function strictAcceptanceOwner(
  policy: StrictPublishAcceptance | undefined,
  owner: string | undefined,
  now = Date.now(),
): boolean {
  return !!policy && now < policy.expiresAt && owner === policy.apiKeyRecordId;
}
export function strictAcceptanceRequest(
  policy: StrictPublishAcceptance | undefined,
  owner: string,
  keyHash: string,
  bodyHash: string,
  body: Record<string, unknown>,
  now = Date.now(),
): boolean {
  return (
    strictAcceptanceOwner(policy, owner, now) &&
    policy!.requestKeyHash === keyHash &&
    policy!.bodyHash === bodyHash &&
    body.platform === "linkedin" &&
    body.scheduledAt === null &&
    Array.isArray(body.mediaUrls) &&
    body.mediaUrls.length === 0 &&
    (body.reviewedTarget as { kind?: unknown } | undefined)?.kind === "member"
  );
}
