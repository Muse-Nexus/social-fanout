/** Invalid entries fail the complete explicit allowlist closed. */
export function configuredAdminIds(value: string | undefined): ReadonlySet<string> {
  if (!value?.trim()) return new Set();
  const ids = value.split(",").map((id) => id.trim().toLowerCase());
  if (ids.length > 100 || ids.some((id) => !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))) return new Set();
  return new Set(ids);
}
