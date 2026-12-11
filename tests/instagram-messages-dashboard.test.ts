import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { INSTAGRAM_MESSAGES_OAUTH_SCOPES } from "../src/providers/instagram-messages.js";
import { createTestAdapter } from "./helpers.js";

function dashboardSessionCookie(): string {
  const now = Math.floor(Date.now() / 1000);
  const token = [
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    ),
    Buffer.from(
      JSON.stringify({
        exp: now + 3600,
        email: "messages-reviewer@example.com",
      }),
    ).toString("base64url"),
    "signature",
  ].join(".");
  return `pf_sb_token=${encodeURIComponent(token)}`;
}

describe("Instagram Messages dashboard flow", () => {
  it("serves a separate, text-only DM inbox with review-safe reply states", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard?review=instagram-messages")
      .set("Cookie", dashboardSessionCookie())
      .expect(200);

    const embeddedScript = response.text.match(
      /<script>([\s\S]*?)<\/script>/,
    )?.[1];
    expect(embeddedScript).toBeDefined();
    expect(() => new Function(embeddedScript ?? "")).not.toThrow();

    expect(response.text).toContain('data-section="inbox"');
    expect(response.text).not.toContain('data-section="comments"');
    expect(response.text).not.toContain('data-section="messages"');
    expect(response.text).toContain('id="section-inbox"');
    expect(response.text).toContain('id="inbox-comments-panel"');
    expect(response.text).toContain('id="inbox-messages-panel"');
    expect(response.text).toContain('id="instagram-messages-review-card"');
    expect(response.text).toContain("Messages review walkthrough");
    expect(response.text).toContain("instagram_business_manage_messages");
    expect(response.text).toContain(
      'requestedPublishingReviewMode === "instagram-messages"',
    );
    expect(response.text).toContain(
      'return "/dashboard?review=instagram-messages"',
    );
    expect(response.text).toContain('selectSection("messages")');
    expect(response.text).toContain(
      'if (section === "inbox") {',
    );
    expect(response.text).toContain("focusInboxLane(requestedInboxLane");

    const messagesSectionStart = response.text.indexOf(
      '<div id="inbox-messages-panel" role="tabpanel" hidden>',
    );
    const messagesSectionEnd = response.text.indexOf(
      '<div class="toast" id="toast">',
      messagesSectionStart,
    );
    const messagesSection = response.text.slice(
      messagesSectionStart,
      messagesSectionEnd,
    );
    expect(messagesSectionStart).toBeGreaterThan(-1);
    expect(messagesSectionEnd).toBeGreaterThan(messagesSectionStart);
    expect(messagesSection).toContain("Private message inbox");
    expect(messagesSection).toContain("recipient is derived from the");
    expect(messagesSection).toContain("this form accepts text only");
    expect(messagesSection).toContain("Send reply on Instagram");
    expect(messagesSection).toContain(
      "This completes the reviewer-requested two-way",
    );
    expect(messagesSection).not.toContain("Human Agent");
    expect(messagesSection).not.toContain("automation");
    expect(messagesSection).not.toContain("media attachment");

    const messagesScriptStart = response.text.indexOf(
      "const INSTAGRAM_MESSAGES_REPLY_LIMIT = 1000;",
    );
    const messagesScriptEnd = response.text.indexOf(
      "async function loadTikTokComments(options = {})",
      messagesScriptStart,
    );
    const messagesScript = response.text.slice(
      messagesScriptStart,
      messagesScriptEnd,
    );
    expect(messagesScriptStart).toBeGreaterThan(-1);
    expect(messagesScriptEnd).toBeGreaterThan(messagesScriptStart);
    expect(messagesScript).toContain(
      "/v1/inbox?provider=instagram_messages&limit=50",
    );
    expect(messagesScript).toContain(
      'event.provider === "instagram_messages"',
    );
    expect(messagesScript).toContain('event.eventType === "message"');
    expect(messagesScript).toContain("event.providerOccurredAt");
    expect(messagesScript).toContain("Math.min(providerOccurredAt, receivedAt)");
    expect(messagesScript).toContain("if (anchor > now)");
    expect(messagesScript).toContain(
      "const INSTAGRAM_MESSAGES_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;",
    );
    expect(messagesScript).toContain(
      'maxlength="${INSTAGRAM_MESSAGES_REPLY_LIMIT}"',
    );
    expect(messagesScript).toContain("characters remaining");
    expect(messagesScript).toContain("newInstagramMessageIdempotencyKey");
    expect(messagesScript).toContain('"idempotency-key": idempotencyKey');
    expect(messagesScript).toContain("body: JSON.stringify({ text })");
    expect(messagesScript).toContain('method: "POST"');
    expect(messagesScript).toContain(
      'API + "/v1/inbox/" + encodeURIComponent(id) + "/reply"',
    );
    expect(messagesScript).toContain("Reply window expired");
    expect(messagesScript).toContain("Reconnect Instagram Messages");
    expect(messagesScript).toContain("Reply locked — outcome unknown");
    expect(messagesScript).toContain(
      "Reply to ${esc(sender)} confirmed by Instagram",
    );
    expect(messagesScript).toContain(
      'const sender = event.authorName || event.authorId || "Instagram user";',
    );
    expect(messagesScript).toContain("Do not retry");
    expect(messagesScript).toContain(
      "account.capabilities?.messages === true",
    );
    expect(messagesScript).not.toContain('account.status === "active"');
    expect(messagesScript).not.toContain("recipientId");
    expect(messagesScript).not.toContain("recipient:");
    expect(messagesScript).not.toContain("/visibility");
    expect(messagesScript).not.toContain("/dismiss");
    expect(messagesScript).not.toContain("instagram_comments");

    expect(response.text).toContain(
      "/v1/inbox?provider=instagram_comments&limit=50",
    );
    expect(response.text).toContain(
      "/v1/inbox?provider=instagram_messages&limit=50",
    );
  });

  it("gates each open-window composer on that connection's active Messages grant", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });
    const response = await request(app)
      .get("/dashboard?review=instagram-messages")
      .set("Cookie", dashboardSessionCookie())
      .expect(200);
    const embeddedScript = response.text.match(
      /<script>([\s\S]*?)<\/script>/,
    )?.[1];
    expect(embeddedScript).toBeDefined();
    const messagesScriptStart = embeddedScript?.indexOf(
      "const INSTAGRAM_MESSAGES_REPLY_LIMIT = 1000;",
    ) ?? -1;
    const messagesScriptEnd = embeddedScript?.indexOf(
      "async function loadInstagramComments(options = {})",
      messagesScriptStart,
    ) ?? -1;
    const messagesScript = embeddedScript?.slice(
      messagesScriptStart,
      messagesScriptEnd,
    ) ?? "";

    expect(messagesScript).toContain(
      "const accessHealth = await loadInstagramMessagesAccess();",
    );
    expect(messagesScript).toContain(
      ".map((event) => renderInstagramMessage(event, accessHealth))",
    );
    expect(messagesScript).toContain(
      "health.connectionStates.get(event.connectionId)",
    );
    expect(messagesScript).toContain('data-instagram-message-grant="${esc(grantState)}"');

    const functionStart = messagesScript.indexOf(
      "function instagramMessageReplyAllowed(",
    );
    const functionEnd = messagesScript.indexOf(
      "\n      function instagramMessageReplyWindow",
      functionStart,
    );
    expect(functionStart).toBeGreaterThan(-1);
    expect(functionEnd).toBeGreaterThan(functionStart);
    const replyAllowed = new Function(
      `return (${messagesScript.slice(functionStart, functionEnd).trim()});`,
    )() as (
      status: string,
      replyWindowState: string,
      outcomeBlocking: boolean,
      grantState: string,
    ) => boolean;

    expect(replyAllowed("new", "open", false, "active")).toBe(true);
    for (const unavailableGrant of [
      "pending",
      "reconnect_required",
      "unavailable",
    ]) {
      expect(replyAllowed("new", "open", false, unavailableGrant)).toBe(false);
    }
    expect(replyAllowed("new", "expired", false, "active")).toBe(false);
    expect(replyAllowed("new", "open", true, "active")).toBe(false);
  });

  it("derives Messages readiness from protected grant evidence without leaking credentials", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const owner = fingerprintApiKey("test-key");
    const base = {
      userId: "messages-app-user",
      appScopedUserId: "messages-app-user",
      instagramUserId: "ig-professional",
      messagesAccessToken: "messages-secret-token",
      messagesScopes: [...INSTAGRAM_MESSAGES_OAUTH_SCOPES],
      messagesGrantedViaOAuth: true,
      useCase: "messages",
    };
    const active = await connectionsStore.create({
      apiKeyId: owner,
      provider: "instagram_messages",
      handle: "active",
      credentials: {
        ...base,
        messagesGrantState: "active",
        messagesExpiresAt: Date.now() + 60_000,
      },
    });
    const expired = await connectionsStore.create({
      apiKeyId: owner,
      provider: "instagram_messages",
      handle: "expired",
      credentials: {
        ...base,
        messagesGrantState: "active",
        messagesExpiresAt: Date.now() - 1,
      },
    });
    const reconnect = await connectionsStore.create({
      apiKeyId: owner,
      provider: "instagram_messages",
      handle: "reconnect",
      credentials: {
        ...base,
        messagesGrantState: "reconnect_required",
        messagesExpiresAt: Date.now() + 60_000,
      },
    });
    const pending = await connectionsStore.create({
      apiKeyId: owner,
      provider: "instagram_messages",
      handle: "pending",
      credentials: {
        ...base,
        messagesGrantedViaOAuth: false,
        messagesGrantState: "pending",
        messagesExpiresAt: undefined,
      },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
    });

    const response = await request(app)
      .get("/dashboard/api/connections?scope=selected")
      .set("x-api-key", "test-key")
      .expect(200);
    const account = (id: string) =>
      response.body.accounts.find((candidate: { id: string }) => candidate.id === id);

    expect(account(active.id).capabilities).toEqual({
      messages: true,
      pendingMessages: false,
      messagesReconnectRequired: false,
    });
    expect(account(expired.id).capabilities).toEqual({
      messages: false,
      pendingMessages: false,
      messagesReconnectRequired: true,
    });
    expect(account(reconnect.id).capabilities).toEqual({
      messages: false,
      pendingMessages: false,
      messagesReconnectRequired: true,
    });
    expect(account(pending.id).capabilities).toEqual({
      messages: false,
      pendingMessages: true,
      messagesReconnectRequired: false,
    });
    expect(JSON.stringify(response.body)).not.toContain("messages-secret-token");
    expect(JSON.stringify(response.body)).not.toContain(
      "instagram_business_manage_messages",
    );
  });
});
