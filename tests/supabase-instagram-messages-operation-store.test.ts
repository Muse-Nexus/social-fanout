import { describe, expect, it, vi } from "vitest";
import {
  createSupabaseInstagramMessagesOperationStore,
  INSTAGRAM_MESSAGES_OPERATION_REQUEST_TIMEOUT_MS,
} from "../src/lib/supabase-instagram-messages-operation-store.js";

const reservation = {
  connectionId: "11111111-1111-4111-8111-111111111111",
  operation: "activation" as const,
  ownerId: "22222222-2222-4222-8222-222222222222",
  reservationId: "33333333-3333-4333-8333-333333333333",
  providerUnsubscribed: false,
};

describe("Supabase Instagram Messages operation-store freshness", () => {
  it("rejects a successful renew response that arrives after its freshness deadline", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      now = 16;
      return Response.json(true);
    }) as unknown as typeof fetch;
    const store = createSupabaseInstagramMessagesOperationStore({
      url: "https://supabase.example.test",
      serviceRoleKey: "service-role-test-key",
      fetchImpl,
      requestTimeoutMs: 15,
      now: () => now,
    });

    await expect(
      store.renew({
        reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
      }),
    ).rejects.toThrow(/freshness deadline/i);
  });

  it("caps an oversized configured deadline at the safe operation maximum", async () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const store = createSupabaseInstagramMessagesOperationStore({
      url: "https://supabase.example.test",
      serviceRoleKey: "service-role-test-key",
      fetchImpl: (async () => Response.json(true)) as typeof fetch,
      requestTimeoutMs: Number.MAX_SAFE_INTEGER,
    });

    await expect(
      store.renew({
        reservation,
        expectedApiKeyFingerprint: "owner-fingerprint",
      }),
    ).resolves.toBe(true);
    expect(timeoutSpy).toHaveBeenCalledWith(
      expect.any(Function),
      INSTAGRAM_MESSAGES_OPERATION_REQUEST_TIMEOUT_MS,
    );
    timeoutSpy.mockRestore();
  });
});
