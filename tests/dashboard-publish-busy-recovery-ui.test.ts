import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
function between(start: string, end: string): string {
  const from = html.indexOf(start), to = html.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing ${start}`);
  return html.slice(from, to);
}
function harness(kind: "uploaded file" | "text first comment") {
  const target = { provider: "meta", platform: "facebook", connectionId: "connection", targetKind: "page", targetId: "page", pageId: "page" };
  const nodes = new Map<string, any>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: id === "quick-publish-text" ? "Post text" : "", disabled: false,
      children: [] as any[], style: {},
      append(...items: any[]) { this.children.push(...items); },
      replaceChildren(...items: any[]) { this.children = items; },
    });
    return nodes.get(id);
  };
  let resolve!: (value: unknown) => void, reject!: (error: Error) => void;
  const pending = new Promise((yes, no) => { resolve = yes; reject = no; });
  const send = vi.fn(() => pending), renderOwned = vi.fn(), renderComment = vi.fn(), toast = vi.fn(), showResult = vi.fn();
  const ctx: any = {
    activeKey: "old-key", selectedKeyRevision: 1, quickPublishBatchBusy: false, quickUploadBusy: false,
    keyAuthHeaders: () => ({}), quickPublishScheduleValue: () => ({ ok: true, scheduledAt: null }),
    quickFirstCommentOptions: new Map(kind === "text first comment" ? [["target", { enabled: true }]] : []),
    quickUploadConfig: { targets: [target], capabilities: [{ provider: "meta", platform: "facebook", targetKinds: ["page"], mimes: ["image/jpeg"], maxBytes: 100 }] },
    quickOwnedSelectedTargets: new Set([JSON.stringify([target.provider, target.platform, target.connectionId, target.targetKind, target.targetId])]),
    quickOwnedMedia: () => kind === "uploaded file" ? [{ id: "asset", mime: "image/jpeg", bytes: 10 }] : [],
    confirmXText: () => true, quickFirstCommentVisibleTargets: () => [target], quickFirstCommentTargetId: () => "target",
    quickFirstCommentCapability: {}, document: { getElementById: node, createElement: (tag: string) => node(`created-${tag}-${nodes.size}`), createTextNode: (text: string) => ({ textContent: text }) },
    window: { confirm: () => true, SFOwnedMedia: { canonical: (body: unknown) => body }, SFFirstComment: { validate: () => ({ text: "Comment", commentsConnectionId: "comments" }), sendOrdinary: send, result: () => "Published" } },
    runOrdinaryOwnedQuickPublish: send, renderQuickOwnedTargets: renderOwned, renderQuickFirstComment: renderComment,
    renderQuickPublishDestinations: vi.fn(() => renderComment()), renderQuickPublishCommand: vi.fn(), renderQuickFirstCommentCommand: vi.fn(), showQuickPublishResult: showResult, loadStats: vi.fn(), loadPosts: vi.fn(), toast,
  };
  // Use the real button-state function to verify the new key is not blindly enabled.
  ctx.selectedQuickPublishConnection = () => ({});
  ctx.quickPublishPlatform = () => "bluesky";
  ctx.selectedQuickPublishPlatform = () => ctx.activeKey ? "bluesky" : undefined;
  ctx.providerLabel = (value: string) => value;
  ctx.quickPublishDestinations = [];
  runInNewContext(between("function updateQuickPublishButton()", "function updateQuickPublishTarget()"), ctx);
  const source = kind === "uploaded file"
    ? between("async function publishQuickOwnedGroup()", "function quickOrdinaryOwnedTarget()")
    : between("async function publishQuickTextComment()", "async function quickPublish()");
  runInNewContext(source, ctx);
  const publish = () => kind === "uploaded file" ? ctx.publishQuickOwnedGroup() : ctx.publishQuickTextComment();
  return { ctx, publish, resolve, reject, send, renderOwned, renderComment, toast, showResult, node, target, button: node("quick-publish-submit") };
}

describe.each(["uploaded file", "text first comment"] as const)("%s busy recovery", (kind) => {
  it.each(["success", "error"])("releases the lock after a stale-key %s without rendering old results", async (outcome) => {
    const h = harness(kind), pending = h.publish();
    expect(h.ctx.quickPublishBatchBusy).toBe(true);
    await h.publish();
    expect(h.send).toHaveBeenCalledTimes(1);
    h.ctx.activeKey = "new-key"; h.ctx.selectedKeyRevision++;
    h.renderOwned.mockClear(); h.renderComment.mockClear();
    if (outcome === "success") h.resolve({ id: "command", receipts: [] }); else h.reject(new Error("old-key error"));
    await pending;
    expect(h.ctx.quickPublishBatchBusy).toBe(false);
    expect(h.button.disabled).toBe(false);
    expect(h.button.textContent).not.toBe("Sending…");
    expect(h.renderOwned).toHaveBeenCalled();
    expect(h.ctx.renderQuickPublishDestinations).toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.showResult).not.toHaveBeenCalled();
  });
  it("re-enables the current key's destination and comment controls loaded during the old request", async () => {
    const h = harness(kind), pending = h.publish();
    h.ctx.activeKey = "new-key"; h.ctx.selectedKeyRevision++;
    h.ctx.quickUploadConfig.protocol = "ordinary-owned-v2";
    h.ctx.quickFirstCommentCapability = {
      available: true, targets: [{ publishingConnectionId: "connection", pageId: "page", label: "New key Page", commentsConnectionId: "new-comments" }],
    };
    h.ctx.window.SFFirstComment.description = () => "First comment";
    h.ctx.quickFirstCommentOptions.clear();
    h.ctx.quickUploadAttachments = [];
    h.ctx.quickFirstCommentCommand = null;
    h.ctx.updateQuickOwnedCommentAction = vi.fn();
    h.ctx.renderQuickOwnedComment = vi.fn();
    h.ctx.updateQuickPublishTiming = h.ctx.updateQuickPublishButton;
    runInNewContext(between("function renderQuickOwnedTargets()", "function renderQuickOwnedComment()"), h.ctx);
    runInNewContext(between("function renderQuickFirstComment()", "function renderQuickFirstCommentCommand()"), h.ctx);
    runInNewContext(between("function renderQuickPublishDestinations()", "function clearQuickPublishDestinations()"), h.ctx);
    const ownedCheck = () => h.node("quick-owned-target-list").children[0].children[0];
    const commentCheck = () => h.node("quick-first-comment-targets").children[0].children[1].children[0];
    h.ctx.renderQuickOwnedTargets(); h.ctx.renderQuickPublishDestinations();
    expect(ownedCheck().disabled).toBe(true);
    expect(commentCheck().disabled).toBe(true);
    expect(h.node("quick-publish-batch-add").disabled).toBe(true);
    h.resolve(null); await pending;
    expect(ownedCheck().disabled).toBe(false);
    expect(commentCheck().disabled).toBe(false);
    expect(h.node("quick-publish-batch-add").disabled).toBe(false);
    expect(h.showResult).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("keeps publishing disabled after sign-out while releasing the shared lock", async () => {
    const h = harness(kind), pending = h.publish();
    h.ctx.activeKey = ""; h.ctx.selectedKeyRevision++;
    h.resolve(null); await pending;
    expect(h.ctx.quickPublishBatchBusy).toBe(false);
    expect(h.button.disabled).toBe(true);
  });
  it.each(["success", "error"])("preserves same-key %s cleanup and rendering", async (outcome) => {
    const h = harness(kind), pending = h.publish();
    if (outcome === "success") h.resolve({ id: "command", receipts: [] }); else h.reject(new Error("publish error"));
    await pending;
    expect(h.ctx.quickPublishBatchBusy).toBe(false);
    expect(h.button.disabled).toBe(false);
    expect(kind === "uploaded file" ? h.renderOwned : h.renderComment).toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledTimes(outcome === "error" ? 1 : 0);
  });
});
