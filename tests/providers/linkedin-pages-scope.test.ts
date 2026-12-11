import { describe, expect, it } from "vitest";
import { hasOrganizationAdminScope } from "../../src/providers/linkedin.js";

describe("LinkedIn organization-admin scope detection", () => {
  it("accepts rw_organization_admin (Community Management API)", () => {
    expect(
      hasOrganizationAdminScope(
        new Set(["rw_organization_admin", "w_organization_social"]),
      ),
    ).toBe(true);
  });

  it("still accepts the legacy r_organization_admin", () => {
    expect(hasOrganizationAdminScope(new Set(["r_organization_admin"]))).toBe(
      true,
    );
  });

  it("is false without any organization-admin scope", () => {
    expect(
      hasOrganizationAdminScope(new Set(["w_member_social", "openid"])),
    ).toBe(false);
  });
});
