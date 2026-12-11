import { describe, it, expect, vi } from "vitest";
import { createMusaInbox } from "../src/lib/musa-inbox.js";
import { createMemoryEngagementStore } from "../src/lib/engagement-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { INSTAGRAM_COMMENTS_OAUTH_SCOPES } from "../src/providers/instagram.js";
async function fixture() {
  const events = createMemoryEngagementStore(),
    connections = createMemoryConnectionsStore();
  let time = Date.now();
  const connection = await connections.create({
    apiKeyId: "owned-key",
    provider: "instagram_comments",
    handle: "Synthetic theatre",
    credentials: {
      accessToken: "synthetic-secret",
      commentsAccessToken: "synthetic-secret",
      commentsExpiresAt: time + 3600000,
      userId: "app-user",
      appScopedUserId: "app-user",
      instagramUserId: "ig-theatre",
      scopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsScopes: [...INSTAGRAM_COMMENTS_OAUTH_SCOPES],
      commentsGrantedViaOAuth: true,
      commentsGrantState: "active",
      useCase: "comments",
    },
  });
  const event = (await events.ingest({
    apiKeyFingerprint: "owned-key",
    connectionId: connection.id,
    provider: "instagram_comments",
    platform: "instagram",
    eventType: "comment",
    externalId: "private-target",
    authorName: "Casey",
    text: "When is the show?",
    raw: { access_token: "synthetic-secret" },
  }))!;
  const inbox = createMusaInbox({
    enabled: true,
    events,
    connections,
    now: () => time,
  });
  const dispatch = vi.fn(async () => {
    const claimed = await events.claimReply(event.id, "owned-key");
    if (!claimed) return new Response(null, { status: 409 });
    await events.completeReply(
      event.id,
      "owned-key",
      "private-provider-reply",
      "Friday at 7.",
    );
    return new Response(null, { status: 200 });
  });
  const review = async () =>
    (
      await inbox(
        "owned-key",
        { action: "review", id: event.id, text: "Friday at 7." },
        dispatch,
      )
    ).review as {
      digest: string;
      expiresAt: string;
      event: { canReply: boolean };
    };
  return {
    events,
    connections,
    connection,
    event,
    inbox,
    dispatch,
    review,
    tick: () => (time += 300001),
  };
}
describe("Musa scoped engagement review", () => {
  it("projects only owned recent messages and no provider IDs, raw payloads or credentials", async () => {
    const f = await fixture();
    const r = await f.inbox("owned-key", { action: "list" }, f.dispatch);
    expect(JSON.stringify(r)).not.toMatch(
      /synthetic-secret|private-target|access_token|apiKeyFingerprint|connectionId/,
    );
    expect(r.events as object[]).toHaveLength(1);
    expect(
      await f.inbox("other-key", { action: "list" }, f.dispatch),
    ).toMatchObject({ events: [] });
    await expect(
      f.inbox("other-key", { action: "get", id: f.event.id }, f.dispatch),
    ).rejects.toThrow();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it("review is read-only; exact confirmed reply reuses durable canonical handler and cannot replay", async () => {
    const f = await fixture(),
      r = await f.review();
    expect(r.event.canReply).toBe(true);
    expect(f.dispatch).not.toHaveBeenCalled();
    const body = {
      action: "reply",
      id: f.event.id,
      text: "Friday at 7.",
      digest: r.digest,
      expiresAt: r.expiresAt,
      confirmed: true,
    };
    expect(await f.inbox("owned-key", body, f.dispatch)).toMatchObject({
      receipt: { state: "confirmed", event: { status: "replied" } },
    });
    expect(f.dispatch).toHaveBeenCalledOnce();
    await expect(f.inbox("owned-key", body, f.dispatch)).rejects.toThrow();
    expect(f.dispatch).toHaveBeenCalledOnce();
  });
  it("changed reply, event status, account version, missing confirmation and expiry all refuse", async () => {
    for (const mode of [
      "text",
      "status",
      "connection",
      "confirmation",
      "expired",
    ]) {
      const f = await fixture(),
        r = await f.review();
      const body = {
        action: "reply",
        id: f.event.id,
        text: mode === "text" ? "Different reply" : "Friday at 7.",
        digest: r.digest,
        expiresAt: r.expiresAt,
        confirmed: mode !== "confirmation",
      };
      if (mode === "status")
        await f.events.setStatus(f.event.id, "owned-key", "dismissed");
      if (mode === "connection")
        await f.connections.updateCredentials?.(f.connection.id, {
          commentsGrantState: "reconnect_required",
        });
      if (mode === "expired") f.tick();
      await expect(f.inbox("owned-key", body, f.dispatch)).rejects.toThrow();
      expect(f.dispatch).not.toHaveBeenCalled();
    }
  });
  it("unknown transport results preserve a held canonical reply and never recover by sending again", async () => {
    const f = await fixture(),
      r = await f.review();
    f.dispatch.mockImplementation(async () => {
      await f.events.claimReply(f.event.id, "owned-key");
      throw Error("synthetic-secret");
    });
    const result = await f.inbox(
      "owned-key",
      {
        action: "reply",
        id: f.event.id,
        text: "Friday at 7.",
        digest: r.digest,
        expiresAt: r.expiresAt,
        confirmed: true,
      },
      f.dispatch,
    );
    expect(result).toMatchObject({ receipt: { state: "unknown" } });
    expect(
      await f.inbox("owned-key", { action: "get", id: f.event.id }, f.dispatch),
    ).toMatchObject({ event: { status: "replying", canReply: false } });
    expect(f.dispatch).toHaveBeenCalledOnce();
  });
  it("default-off, extra fields and unsupported or missing grants cannot dispatch", async () => {
    const f = await fixture();
    await expect(
      createMusaInbox({
        enabled: false,
        events: f.events,
        connections: f.connections,
      })("owned-key", { action: "list" }, f.dispatch),
    ).rejects.toThrow("off");
    await expect(
      f.inbox(
        "owned-key",
        { action: "list", provider: "arbitrary" },
        f.dispatch,
      ),
    ).rejects.toThrow("request");
    await f.connections.updateCredentials?.(f.connection.id, {
      commentsGrantedViaOAuth: false,
    });
    expect(
      await f.inbox("owned-key", { action: "get", id: f.event.id }, f.dispatch),
    ).toMatchObject({ event: { canReply: false, reason: "grant_required" } });
    expect(f.dispatch).not.toHaveBeenCalled();
  });
});
it("engagement account inventory is bounded to dedicated owned lanes", async () => {
  const f = await fixture();
  const r = await f.inbox("owned-key", { action: "accounts" }, f.dispatch);
  expect(r).toMatchObject({
    providers: expect.arrayContaining([
      { id: "instagram_comments", available: false },
    ]),
    accounts: [
      {
        id: f.connection.id,
        provider: "instagram_comments",
        label: "Synthetic theatre",
        status: "active",
      },
    ],
  });
  expect(JSON.stringify(r)).not.toContain("synthetic-secret");
  expect(
    await f.inbox("other-key", { action: "accounts" }, f.dispatch),
  ).toMatchObject({ accounts: [] });
});
