import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { grantTokenFingerprint } from "../src/lib/connection-lifecycle.js";
import { createSupabaseConnectionsStore } from "../src/lib/supabase-connections-store.js";
import { createLinkedInProvider, hasLinkedInPublishingGrant } from "../src/providers/linkedin.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createConnectionsRouter } from "../src/routes/connections.js";
import { resolvePublishConnection } from "../src/routes/publish.js";

const member = { accessToken: "fixture-member", user: { sub: "member-1" }, scope: "openid profile w_member_social" };
const page = { accessToken: "fixture-page", organizationUrn: "urn:li:organization:123", scope: "rw_organization_admin,w_organization_social" };
const owner = "fixture-owner-key";
const other = "fixture-different-key";

describe("LinkedIn publishing discovery", () => {
  it("lists eligible connections for the selected key and resolves their actual native publish lanes", async () => {
    const store = createMemoryConnectionsStore();
    const add = (apiKeyId: string, provider: string, handle: string, credentials: Record<string, unknown>) =>
      store.create({ apiKeyId, provider, handle, credentials });
    const personal = await add(owner, "linkedin", "Member", member);
    const company = await add(owner, "linkedin-pages", "Page", page);
    const another = await add(other, "linkedin-pages", "Other", page);
    await add(owner, "linkedin-pages", "Read only", { ...page, scope: "r_organization_social" });
    await add(owner, "linkedin-pages", "Analyst", { ...page, organizationRole: "ANALYST" });
    await add(owner, "linkedin-pages", "Conflicting roles", { ...page, organizationRole: "ADMINISTRATOR", organization: { role: "ANALYST" } });
    await add(owner, "linkedin-pages", "Unbound Page", { ...member, accountType: "organization", organizationId: "123" });
    await add(owner, "linkedin", "Malformed expiry", { ...member, expiresAt: "not-a-date" });
    const members = await store.list(owner);
    const revoked = { ...members[0], id: "inactive", status: "revoked" as const };
    const list = vi.spyOn(store, "list").mockResolvedValue([...members, revoked]);
    const bulkRead = vi.spyOn(store, "listManyWithCredentials");
    const grantRead = vi.spyOn(store, "getOwnedCredentials");
    const attemptedUnscopedRead = vi.spyOn(store, "getCredentials");
    const network = vi.fn<typeof fetch>(async () => { throw Error("Unexpected network access"); });
    const registry = (pagesConfigured = true) => createProviderRegistry({
      providers: (["linkedin", "linkedin-pages"] as const).map(id => createLinkedInProvider({
        id, clientId: "fixture", clientSecret: id === "linkedin-pages" && !pagesConfigured ? undefined : "fixture",
        redirectUri: "https://fixture.invalid/callback", fetchImpl: network,
      })),
    });
    const req = { url: "/v1/publishing/connections", method: "GET", apiKeyFingerprint: owner, headers: {} } as Request;
    const listTargets = async (pagesConfigured = true): Promise<{ id: string; provider: string; handle: string; publishPlatforms: string[] }[]> => {
      const router = createConnectionsRouter({ store, registry: registry(pagesConfigured) });
      return new Promise((resolve, reject) => {
        const res = { json: (payload: { connections: Parameters<typeof resolve>[0] }) => resolve(payload.connections) } as unknown as Response;
        router(req, res, reject);
      });
    };
    const found = await listTargets();
    expect(found).toHaveLength(2);
    for (const conn of [personal, company]) {
      expect(found).toContainEqual({ id: conn.id, provider: conn.provider, handle: conn.handle, status: "active", publishPlatforms: ["linkedin"] });
      const resolution = await resolvePublishConnection(req, { platform: "linkedin", text: "fixture", accountId: conn.id }, store);
      expect(resolution).toMatchObject({ kind: "found", connection: { id: conn.id, provider: conn.provider } });
      expect(registry().resolve("linkedin", conn.provider)?.descriptor.id).toBe(conn.provider);
    }
    expect(found.map(c => c.id)).not.toContain(another.id);
    expect((await listTargets(false)).map(c => c.id)).toEqual([personal.id]);
    expect(list.mock.calls.every(([key]) => key === owner)).toBe(true);
    expect(bulkRead).not.toHaveBeenCalled();
    expect(grantRead.mock.calls.every(([id, key]) => id !== revoked.id && id !== another.id && key === owner)).toBe(true);
    expect(await store.getOwnedCredentials!(another.id, owner, "linkedin-pages")).toBeUndefined();
    expect(await store.getOwnedCredentials!(company.id, owner, "linkedin")).toBeUndefined();
    await store.moveOwned!(company.id, owner, other, company.updatedAt);
    expect((await listTargets()).map(c => c.id)).toEqual([personal.id]); // initial list is now stale
    expect(attemptedUnscopedRead).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });

  it("reads only the selected active LinkedIn grant from Supabase", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async url => {
      const query = new URL(String(url)).searchParams;
      expect(Object.fromEntries(query)).toEqual({ select: "credentials", id: "eq.page", api_key_id: "eq.key",
        provider: "eq.linkedin-pages", status: "eq.active", limit: "1" });
      return new Response("[]", { headers: { "content-type": "application/json" } });
    });
    const store = createSupabaseConnectionsStore({ url: "https://fixture.invalid", serviceRoleKey: "fixture", fetchImpl });
    expect(await store.getOwnedCredentials!("page", "key", "linkedin-pages")).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("requires the saved target's specific write grant and locally usable access", () => {
    expect(hasLinkedInPublishingGrant("linkedin", member)).toBe(true);
    expect(hasLinkedInPublishingGrant("linkedin-pages", page)).toBe(true);
    expect(hasLinkedInPublishingGrant("linkedin-pages", { ...page, expiresAt: Date.now() - 60_000,
      refreshToken: "fixture-refresh", refreshTokenExpiresAt: Date.now() + 86_400_000 })).toBe(true);
    for (const credentials of [
      { ...member, scope: undefined }, { ...member, scope: "w_organization_social" },
      { ...member, user: {} }, { ...member, organizationUrn: "malformed" },
      { ...member, accessToken: "" }, { ...member, expiresAt: Date.now() - 60_000 },
      { ...member, loginRejection: { tokenFingerprint: grantTokenFingerprint(member.accessToken), at: Date.now() } },
    ]) expect(hasLinkedInPublishingGrant("linkedin", credentials)).toBe(false);
    expect(hasLinkedInPublishingGrant("linkedin-pages", { ...page, scope: "rw_organization_admin r_organization_social" })).toBe(false);
  });

  it("honors retained Page roles and target bindings, including older saved layouts", () => {
    const full = { ...page, accountType: "organization", organizationId: "123", memberId: "admin-member",
      organizationRole: "CONTENT_ADMIN", organization: { id: "123", urn: page.organizationUrn, role: "CONTENT_ADMIN" } };
    expect(hasLinkedInPublishingGrant("linkedin-pages", full)).toBe(true);
    expect(hasLinkedInPublishingGrant("linkedin", { accessToken: "fixture", scope: "w_organization_social",
      organization: { urn: "urn:li:organizationBrand:123", id: 123 } })).toBe(true);
    expect(hasLinkedInPublishingGrant("linkedin", { ...member, user: undefined, memberId: "legacy" })).toBe(true);
    for (const credentials of [
      { ...page, organizationRole: "ANALYST" }, { ...page, organization: { role: "ANALYST" } },
      { ...full, organizationRole: "ADMINISTRATOR" }, { ...full, organizationRole: "ANALYST" },
      { ...full, organizationId: "124" }, { ...full, organization: { ...full.organization, urn: "urn:li:organization:456" } },
      { ...full, accountType: "member" },
      { ...member, accountType: "organization", organizationId: "123" },
      { ...member, organization: { id: "123" } }, { ...member, organizationUrn: "" },
    ]) expect(hasLinkedInPublishingGrant("linkedin-pages", credentials)).toBe(false);
  });

  it("distinguishes an unstamped legacy expiry from malformed or expired stored access", () => {
    expect(hasLinkedInPublishingGrant("linkedin", member)).toBe(true);
    for (const expiresAt of ["not-a-date", "", null, false, {}, NaN, Infinity]) {
      expect(hasLinkedInPublishingGrant("linkedin", { ...member, expiresAt })).toBe(false);
    }
    expect(hasLinkedInPublishingGrant("linkedin-pages", { ...page, expiresAt: 1, refreshToken: "fixture-refresh",
      refreshTokenExpiresAt: "not-a-date" })).toBe(false);
    expect(hasLinkedInPublishingGrant("linkedin-pages", { ...page, expiresAt: 1, refreshToken: "fixture-refresh",
      refreshTokenExpiresAt: 1 })).toBe(false);
    const future = Date.now() + 86_400_000;
    for (const expiresAt of [new Date(future).toISOString(), String(future)]) {
      expect(hasLinkedInPublishingGrant("linkedin-pages", { ...page, expiresAt })).toBe(true);
    }
    for (const expiresAt of [new Date(1).toISOString(), "1"]) {
      expect(hasLinkedInPublishingGrant("linkedin-pages", { ...page, expiresAt, refreshToken: "fixture-refresh" })).toBe(false);
    }
  });
});
