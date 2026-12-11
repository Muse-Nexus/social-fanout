import { describe, expect, it, vi } from "vitest";
import { createSupabaseInstagramMessagesSendStore } from "../src/lib/supabase-instagram-messages-send-store.js";

describe("Supabase Instagram Messages send-store deletion", () => {
  it("purges connection-scoped send rows with service-role authorization", async () => {
    const connectionIds = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ];
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe(
        "/rest/v1/instagram_messages_send_actions",
      );
      expect(url.searchParams.get("connection_id")).toBe(
        `in.(${connectionIds.join(",")})`,
      );
      expect(url.searchParams.get("select")).toBe("id");
      expect(init).toMatchObject({
        method: "DELETE",
        headers: {
          apikey: "service-role-test-key",
          Authorization: "Bearer service-role-test-key",
          Prefer: "return=representation",
        },
      });
      return Response.json([{ id: "action-1" }, { id: "action-2" }]);
    }) as unknown as typeof fetch;
    const store = createSupabaseInstagramMessagesSendStore({
      url: "https://supabase.example.test",
      serviceRoleKey: "service-role-test-key",
      fetchImpl,
    });

    await expect(store.deleteByConnectionIds(connectionIds)).resolves.toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects a malformed connection id before issuing a delete", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const store = createSupabaseInstagramMessagesSendStore({
      url: "https://supabase.example.test",
      serviceRoleKey: "service-role-test-key",
      fetchImpl,
    });

    await expect(
      store.deleteByConnectionIds(["not-a-uuid"]),
    ).rejects.toThrow(/invalid.*connection id/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
