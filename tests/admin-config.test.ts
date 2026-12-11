import { describe, expect, it } from "vitest";
import { configuredAdminIds } from "../src/lib/admin-config.js";

describe("explicit owner and QA identifiers", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  it("normalizes and deduplicates explicit UUIDs", () => {
    expect([...configuredAdminIds(` ${id.toUpperCase()},${id} `)]).toEqual([id]);
  });
  it("defaults empty and rejects the complete list when any entry is invalid", () => {
    for (const value of [undefined, "", " ", "owner@example.test", `${id},`, `${id},admin`, Array(101).fill(id).join(",")]) {
      expect(configuredAdminIds(value).size).toBe(0);
    }
  });
});
