/**
 * Canonical Instagram username used for delegated OAuth account binding.
 *
 * Instagram usernames are case-insensitive and contain at most 30 letters,
 * digits, periods, or underscores. A leading @ is accepted at the API edge but
 * is never stored in private OAuth transaction state.
 */
export function normalizeInstagramHandle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const username = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) return undefined;
  return username.toLowerCase();
}
