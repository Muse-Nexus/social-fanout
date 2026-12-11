import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");

function between(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing dashboard function: ${start}`);
  return html.slice(from, to);
}

type Node = {
  textContent: string;
  value: string;
  hidden: boolean;
  focused: number;
  focus: () => void;
  classList: { add: (name: string) => void; remove: (name: string) => void };
};

function node(): Node {
  const created: Node = {
    textContent: "",
    value: "",
    hidden: true,
    focused: 0,
    focus() {
      created.focused += 1;
    },
    classList: { add() {}, remove() {} },
  };
  return created;
}

function harness(response: { status: number; body: unknown }) {
  const source = [
    between("function oneTimeKeyElements", "function togglePublishingKeyForm"),
  ].join("\n");
  const ids = new Map<string, Node>();
  for (const id of [
    "newKeyBanner", "newKeyValue", "publishingKeyBanner", "publishingKeyValue",
    "new-key-copy", "publishing-key-copy",
    "new-key-heading", "new-key-warning", "publishing-key-heading",
  ]) ids.set(id, node());
  const input = Object.assign(node(), { select() {} });
  const copy = node();
  const slot = Object.assign(node(), {
    querySelector: (selector: string) => (selector === "input" ? input : copy),
  });
  const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const toasts: string[] = [];
  const clipboard: string[] = [];
  const run = new Function("env", `
    const { ids, slot, requests, toasts, clipboard, response } = env;
    const API = "";
    const CSS = { escape: (value) => value };
    const document = {
      getElementById: (id) => ids.get(id) ?? null,
      querySelector: (selector) => selector === '.key-reveal[data-key-id="key-1"]' ? slot : null,
    };
    const navigator = { clipboard: { writeText: async (text) => { clipboard.push(text); } } };
    const keyAuthHeaders = () => ({ Authorization: "Bearer eyJ.session" });
    const messageFrom = (data, fallback) => data.message || fallback;
    const toast = (message) => toasts.push(message);
    const dashboardFetch = async (url, init) => {
      requests.push({ url, method: init.method, headers: init.headers });
      return { ok: response.status < 300, status: response.status, json: async () => response.body };
    };
    ${source}
    return { revealKey, copyRevealedKey, hideRevealedKey, showOneTimeKey };
  `);
  const api = run({ ids, slot, requests, toasts, clipboard, response });
  return { ...api, ids, slot, input, copy, requests, toasts, clipboard };
}

describe("dashboard key viewing", () => {
  it("fetches a key into its row, copies it, and clears it on hide", async () => {
    const h = harness({ status: 200, body: { id: "key-1", key: "spk_visible" } });
    await h.revealKey("key-1");
    expect(h.requests).toEqual([
      {
        url: "/dashboard/api/api-keys/key-1/reveal",
        method: "POST",
        headers: { Authorization: "Bearer eyJ.session" },
      },
    ]);
    expect(h.slot.hidden).toBe(false);
    expect(h.input.value).toBe("spk_visible");
    expect(h.copy.focused).toBe(1);
    await h.copyRevealedKey("key-1");
    expect(h.clipboard).toEqual(["spk_visible"]);
    h.hideRevealedKey("key-1");
    expect(h.slot.hidden).toBe(true);
    expect(h.input.value).toBe("");
  });

  it("surfaces the server's explanation when a key is not viewable", async () => {
    const h = harness({
      status: 409,
      body: { error: "key_not_viewable_yet", message: "Not viewable yet." },
    });
    await h.revealKey("key-1");
    expect(h.toasts).toEqual(["Not viewable yet."]);
    expect(h.slot.hidden).toBe(true);
    expect(h.input.value).toBe("");
  });

  it("tells the owner a new key is viewable later only when it is", () => {
    const h = harness({ status: 200, body: {} });
    h.showOneTimeKey("spk_new", "settings", true);
    expect(h.ids.get("new-key-warning")?.textContent).toContain("view it again anytime");
    h.showOneTimeKey("spk_new", "settings", false);
    expect(h.ids.get("new-key-warning")?.textContent).toBe("⚠️ You won't be able to see it again.");
  });

  it("renders Show key only for viewable keys", () => {
    const row = between("el.innerHTML = keys", ".join(\"\");");
    expect(row).toContain("k.revealReady === true");
    expect(row).toContain("revealKey(");
    expect(row).toContain('class="key-reveal" data-key-id="');
  });
});
