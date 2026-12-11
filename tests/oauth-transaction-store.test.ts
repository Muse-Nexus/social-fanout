import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createMemoryOAuthTransactionStore, createSupabaseOAuthTransactionStore, type OAuthTransaction } from "../src/lib/oauth-transaction-store.js";

const transaction: OAuthTransaction = {
  apiKeyFingerprint: "a".repeat(64), apiKeyRecordId: "fixture-owner", provider: "twitter",
  ownerUserId: "00000000-0000-4000-8000-000000000001", authorizationUrl: "https://provider.example/oauth",
  nonce: "b".repeat(32), issuedAt: "2026-09-06T00:00:00.000Z", returnTo: "/", pkceCodeVerifier: "v".repeat(43),
};
const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });

describe("OAuth transaction storage boundary", () => {
  it("sends only a hash of the opaque state to storage and consumes by provider", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response(true)).mockResolvedValueOnce(response(transaction)).mockResolvedValueOnce(response(null)).mockResolvedValueOnce(response(true)).mockResolvedValueOnce(response(true));
    const store = createSupabaseOAuthTransactionStore({ url: "https://database.example.invalid/", serviceRoleKey: "synthetic-service-key", fetchImpl });
    const state = await store.create(transaction);
    expect(state).toMatch(/^sfoauth_[A-Za-z0-9_-]{43}$/);
    expect(state).not.toContain(transaction.pkceCodeVerifier);
    const hash = createHash("sha256").update(state).digest("hex");
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ p_state_hash: hash, p_payload: transaction });
    expect(await store.consume(state, "twitter", "c".repeat(64))).toEqual(transaction);
    expect(fetchImpl.mock.calls[1][0]).toBe("https://database.example.invalid/rest/v1/rpc/consume_provider_oauth_transaction");
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({ p_state_hash: hash, p_expected_provider: "twitter", p_browser_hash: "c".repeat(64) });
    expect(await store.consume(state, undefined, "c".repeat(64))).toBeUndefined();
    expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body)).p_expected_provider).toBeNull();
    await expect(store.checkReadiness()).resolves.toBeUndefined();
    expect(fetchImpl.mock.calls.every(([,init]) => !String(init?.body).includes(state))).toBe(true);
  });

  it("routes only a valid private LinkedIn review envelope to the narrow RPC",async()=>{
    const fetchImpl=vi.fn<typeof fetch>().mockImplementation(async()=>response(true));
    const store=createSupabaseOAuthTransactionStore({url:'https://database.example.invalid',serviceRoleKey:'synthetic',fetchImpl});
    const connectionId='10000000-0000-0000-0000-000000000001';
    const review:OAuthTransaction={...transaction,provider:'linkedin-pages',useCase:'engagement-review',replaceConnectionId:connectionId,linkedInReview:{connectionId,connectionVersion:'2026-11-01T00:00:00Z',organizationId:'123',apiKeyRecordId:transaction.apiKeyRecordId,ownerUserId:transaction.ownerUserId,existingScopes:['rw_organization_admin','w_organization_social']}};
    await store.create(review);expect(fetchImpl.mock.calls[0][0]).toBe('https://database.example.invalid/rest/v1/rpc/create_linkedin_review_oauth_transaction');
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)).p_payload).toEqual(review);
    await expect(store.create({...review,provider:'twitter'})).rejects.toThrow('review transaction is invalid');expect(fetchImpl).toHaveBeenCalledTimes(1);
    await store.create(transaction);expect(fetchImpl.mock.calls[1][0]).toBe('https://database.example.invalid/rest/v1/rpc/create_provider_oauth_transaction');
  });

  it("rejects malformed public states without contacting storage", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const store = createSupabaseOAuthTransactionStore({ url: "https://database.example.invalid", serviceRoleKey: "synthetic-service-key", fetchImpl });
    for (const state of ["", "legacy.signed", "sfoauth_" + "a".repeat(42), "sfoauth_" + "/".repeat(43)]) {
      expect(await store.consume(state, undefined, "c".repeat(64))).toBeUndefined();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([false, {}, [], { ...transaction, nonce: "invalid" }, { ...transaction, pkceCodeVerifier: 123 }])("fails closed on invalid consume replies %#", async value => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response(value));
    const store = createSupabaseOAuthTransactionStore({ url: "https://database.example.invalid", serviceRoleKey: "synthetic-service-key", fetchImpl });
    await expect(store.consume("sfoauth_" + "a".repeat(43), undefined, "c".repeat(64))).rejects.toThrow("response is invalid");
  });

  it("does not propagate storage error bodies or transport errors", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("private synthetic DB diagnostic", { status: 500 })).mockRejectedValueOnce(new Error("private synthetic transport diagnostic"));
    const store = createSupabaseOAuthTransactionStore({ url: "https://database.example.invalid", serviceRoleKey: "synthetic-service-key", fetchImpl });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(store.create(transaction)).rejects.toThrow(/^OAuth transaction storage is unavailable\. Start connecting again\.$/);
    }
  });

  it("readiness requires a positive schema receipt", async () => {
    const store = createSupabaseOAuthTransactionStore({ url: "https://database.example.invalid", serviceRoleKey: "synthetic-service-key", fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response(false)) });
    await expect(store.checkReadiness()).rejects.toThrow("schema is unavailable");
  });

  it("uses dedicated inspect and bind RPCs for a marked delegated Instagram transaction", async () => {
    const delegated: OAuthTransaction = {
      ...transaction,
      provider: "instagram",
      useCase: "publishing",
      handoffMode: "delegated_instagram",
      expectedAccountHandle: "expected.account",
    };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(delegated))
      .mockResolvedValueOnce(response(delegated));
    const store = createSupabaseOAuthTransactionStore({ url: "https://database.example.invalid", serviceRoleKey: "synthetic-service-key", fetchImpl });
    const state = "sfoauth_" + "a".repeat(43);
    const hash = createHash("sha256").update(state).digest("hex");
    await expect(store.getForDelegate(state)).resolves.toEqual(delegated);
    await expect(store.bindDelegate(state, "d".repeat(64))).resolves.toEqual(delegated);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://database.example.invalid/rest/v1/rpc/get_provider_oauth_transaction_for_delegate",
      "https://database.example.invalid/rest/v1/rpc/bind_provider_oauth_transaction_for_delegate",
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ p_state_hash: hash });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({ p_state_hash: hash, p_browser_hash: "d".repeat(64) });
  });

  it("binds a delegated memory transaction once without accepting an ordinary transaction", async () => {
    const store = createMemoryOAuthTransactionStore();
    const ordinaryState = await store.create(transaction);
    await expect(store.getForDelegate(ordinaryState)).resolves.toBeUndefined();
    await expect(store.bindDelegate(ordinaryState, "d".repeat(64))).resolves.toBeUndefined();

    const delegated: OAuthTransaction = {
      ...transaction,
      provider: "instagram",
      useCase: "publishing",
      handoffMode: "delegated_instagram",
      expectedAccountHandle: "expected.account",
    };
    const state = await store.create(delegated);
    await expect(store.getForDelegate(state)).resolves.toEqual(delegated);
    await expect(store.bindDelegate(state, "d".repeat(64))).resolves.toEqual(delegated);
    await expect(store.bindDelegate(state, "e".repeat(64))).resolves.toBeUndefined();
    await expect(store.consume(state, "instagram", "e".repeat(64))).resolves.toBeUndefined();
    await expect(store.consume(state, "instagram", "d".repeat(64))).resolves.toEqual(delegated);
    await expect(store.consume(state, "instagram", "d".repeat(64))).resolves.toBeUndefined();
  });

  it("fences concurrent memory callbacks before an asynchronous owner check", async () => {
    let release!: (active: boolean) => void;
    const store = createMemoryOAuthTransactionStore({ isOwnerActive: () => new Promise(resolve => { release = resolve; }) });
    const state = await store.create(transaction);
    const bound = store.bind(state, transaction.ownerUserId, "c".repeat(64));
    release(true);
    await bound;
    const first = store.consume(state, undefined, "c".repeat(64));
    await expect(store.consume(state, undefined, "c".repeat(64))).resolves.toBeUndefined();
    release(true);
    await expect(first).resolves.toEqual(transaction);
  });
});
