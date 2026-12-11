/** Strict discovery and dispatch never renew or rotate provider credentials.
 * A known expired grant must be reconnected and reviewed before any claim. */
export function strictCredentialExpired(credentials: Record<string, unknown>, now = Date.now()): boolean {
  return [credentials.expiresAt, credentials.userAccessTokenExpiresAt].some((expiry) =>
    typeof expiry === "number" && (!Number.isFinite(expiry) || expiry <= now + 120_000));
}
