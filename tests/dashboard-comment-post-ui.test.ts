import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
const start = html.indexOf("function renderCommentPostControl(event)");
const end = html.indexOf("function renderFacebookComment(event)", start);
function harness() {
  return new Function(`
    let selectedKeyRevision = 1, activeKey = "a", handler, link;
    const status = { textContent: "" };
    const button = { isConnected: true, disabled: false, dataset: { commentPostId: "event/1" }, parentElement: { querySelector: () => status }, addEventListener: (_, fn) => handler = fn, replaceWith: value => link = value };
    const document = { createElement: () => ({}) };
    const container = { querySelectorAll: () => [button] };
    const requests = [];
    const readDashboardJson = (path, headers, cache) => new Promise(resolve => requests.push({ path, headers, cache, resolve }));
    const keyAuthHeaders = () => ({ "x-api-key": activeKey });
    const messageFrom = (e, fallback) => e.message || fallback;
    const esc = value => String(value).replaceAll('"', '&quot;');
    ${html.slice(start, end)}
    wireCommentPostControls(container);
    return { click: () => handler(), requests, button, status, link: () => link, render: renderCommentPostControl, switchKey: () => { selectedKeyRevision++; activeKey = "b"; } };
  `)();
}
const result = { response: { ok: true }, data: { ok: true, post: { platform: "instagram", url: "https://www.instagram.com/p/ABC/" } } };
describe("comment See post UI", () => {
  it("resolves a safe new-tab link without replacing the comment or reply", async () => {
    const h = harness(); const pending = h.click();
    expect(h.requests[0].path).toBe("/v1/inbox/event%2F1/post");
    expect(h.requests[0].cache).toBe("no-store");
    h.requests[0].resolve(result); await pending;
    expect(h.link()).toMatchObject({ href: "https://www.instagram.com/p/ABC/", target: "_blank", rel: "noopener noreferrer", textContent: "See post ↗" });
  });
  it("discards late results after key switch", async () => {
    const h = harness(); const pending = h.click(); h.switchKey();
    h.requests[0].resolve(result); await pending;
    expect(h.link()).toBeUndefined();
  });
  it("shows unavailable state and permits retry without a bad link", async () => {
    const h = harness(); const pending = h.click();
    h.requests[0].resolve({ response: { ok: true }, data: { ok: true, post: { platform: "instagram", url: "https://evil.test" } } }); await pending;
    expect(h.link()).toBeUndefined(); expect(h.button.disabled).toBe(false);
    expect(h.status.textContent).toContain("unavailable");
  });
  it("does not render post controls for messages or unsupported comment providers", () => {
    const h = harness();
    expect(h.render({ eventType: "message", parentExternalId: "1", provider: "instagram_messages" })).toBe("");
    expect(h.render({ eventType: "comment", parentExternalId: "1", provider: "tiktok_comments" })).toBe("");
    expect(h.render({ eventType: "comment", parentExternalId: "1", provider: "facebook_comments", id: "event" })).toContain("See post");
  });
});
