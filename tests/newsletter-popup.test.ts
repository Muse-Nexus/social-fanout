import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
const script = readFileSync("public/newsletter.js", "utf8");
const key = "socialfanout_newsletter_choice_v1";
function setup(receipt: unknown = { ok: true }, blocked = false, hostname = "socialfanout.com") {
  const stored = new Map<string, string>();
  let analyticsAllowed = false;
  let uuidCount = 0;
  const events = new Map<string, (event: { preventDefault: () => void }) => Promise<void>>();
  const clicks = new Map<string, () => void>();
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const fields: Record<string, { value?: string; checked?: boolean; textContent?: string }> = {
    "popup-updates-email": { value: "reader@example.com" },
    "popup-updates-website": { value: "" },
    "popup-updates-consent": { checked: true },
    "popup-updates-status": { textContent: "" },
  };
  const button = { disabled: false };
  const form = { reportValidity: () => true, reset: vi.fn(), querySelector: () => button, addEventListener: (name: string, fn: (event: { preventDefault: () => void }) => Promise<void>) => events.set(name, fn) };
  const dialog = { open: false, showModal() { this.open = true; }, close() { this.open = false; }, addEventListener() {}, querySelector: (selector: string) => ({ addEventListener: (_name: string, fn: () => void) => clicks.set(selector, fn) }) };
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => receipt });
  const document = { getElementById: (id: string) => id === "newsletter-popup" ? dialog : id === "popup-updates-form" ? form : fields[id] ?? null, querySelector: () => null, activeElement: null, visibilityState: "visible" };
  runInNewContext(script, { document, window: { location: { hostname }, SFConsent: { allowed: () => analyticsAllowed }, crypto: { randomUUID: () => "00000000-0000-4000-8000-" + String(++uuidCount).padStart(12, "0") }, localStorage: { getItem: (k: string) => { if (blocked) throw Error("blocked"); return stored.get(k) ?? null; }, setItem: (k: string, v: string) => stored.set(k, v) } }, fetch, Date, AbortController, setTimeout: (fn: () => void) => { timers.set(++timerId, fn); return timerId; }, clearTimeout: (id: number) => timers.delete(id) });
  return { stored, fields, fetch, dialog, timers, button, allowMeasurement: (value: boolean) => { analyticsAllowed = value; }, submit: () => events.get("submit")!({ preventDefault() {} }), dismiss: () => clicks.get(".newsletter-close")!() };
}
describe("homepage newsletter prompt", () => {
  it("requires consent and silently rejects the bot trap", async () => {
    const h = setup(); h.fields["popup-updates-consent"].checked = false; await h.submit();
    expect(h.fetch).not.toHaveBeenCalled();
    h.fields["popup-updates-consent"].checked = true; h.fields["popup-updates-website"].value = "spam"; await h.submit();
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it("requires explicit JSON success and allows a retry after failure", async () => {
    const h = setup({ ok: false }); await h.submit();
    expect(h.stored.has(key)).toBe(false);
    expect(h.fields["popup-updates-status"].textContent).toContain("couldn't confirm");
    expect(h.button.disabled).toBe(false);
    h.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) }); await h.submit();
    expect(h.stored.has(key)).toBe(true);
  });
  it("sends the newsletter intent required by the live audience service", async () => {
    const h = setup(); await h.submit();
    const payload = JSON.parse(h.fetch.mock.calls[0][1].body);
    expect(payload).not.toHaveProperty("submission_id");
    expect(payload).toMatchObject({ intent: "newsletter", site: "socialfanout", topics: ["socialfanout.updates"], consent: true });
  });
  it("reuses the optional aggregate receipt on retry and rotates it for another address", async () => {
    const h = setup({ ok: false });
    h.allowMeasurement(true);
    await h.submit(); await h.submit();
    const payloads = () => h.fetch.mock.calls.map(args => JSON.parse(args[1].body));
    expect(payloads()[0].submission_id).toBe("00000000-0000-4000-8000-000000000001");
    expect(payloads()[1].submission_id).toBe(payloads()[0].submission_id);
    h.fields["popup-updates-email"].value = "another@example.test";
    await h.submit();
    expect(payloads()[2].submission_id).not.toBe(payloads()[0].submission_id);
    h.allowMeasurement(false);
    await h.submit();
    expect(payloads()[3]).not.toHaveProperty("submission_id");
  });
  it("preserves one-year subscription suppression after closing", async () => {
    const h = setup(); await h.submit(); h.dismiss();
    expect(JSON.parse(h.stored.get(key)!).until).toBeGreaterThan(Date.now() + 364 * 86400000);
    expect(h.dialog.open).toBe(false);
  });
  it("remembers ordinary dismissal for 14 days and stops the delayed prompt", () => {
    const h = setup(); h.dismiss();
    expect(JSON.parse(h.stored.get(key)!).until).toBeGreaterThan(Date.now() + 13 * 86400000);
    expect(h.timers.size).toBe(0);
  });
  it("does not automatically prompt when storage is unavailable", () => {
    expect(setup({ ok: true }, true).timers.size).toBe(0);
  });
  it("does not double-submit while the first request is in flight", async () => {
    const h = setup(); let resolve!: (v: { ok: boolean; json: () => Promise<{ ok: boolean }> }) => void;
    h.fetch.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const first = h.submit(); await h.submit(); expect(h.fetch).toHaveBeenCalledTimes(1);
    resolve({ ok: true, json: async () => ({ ok: true }) }); await first;
  });
  it("stays inert on any host other than the hosted site", async () => {
    for (const hostname of ["localhost", "social.example.org", "socialfanout.com.example.org", "preview.socialfanout.com"]) {
      const h = setup({ ok: true }, false, hostname);
      expect(h.timers.size, hostname).toBe(0);
      await h.submit();
      expect(h.fetch, hostname).not.toHaveBeenCalled();
      expect(h.dialog.open, hostname).toBe(false);
      expect(h.stored.size, hostname).toBe(0);
      expect(h.fields["popup-updates-status"].textContent, hostname).toContain("only available on socialfanout.com");
    }
    const hosted = setup({ ok: true }, false, "www.socialfanout.com");
    expect(hosted.timers.size).toBe(1);
    await hosted.submit();
    expect(hosted.fetch).toHaveBeenCalledTimes(1);
  });
});
