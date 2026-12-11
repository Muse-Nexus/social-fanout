import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
function between(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing dashboard source: ${start}`);
  return html.slice(from, to);
}

type Destination = { request: Record<string, unknown> };

function harness(fields: { title: string; link: string; platform?: string }) {
  const toast = vi.fn();
  const api = new Function("toast", `
    let quickPublishBatchBusy = false;
    let quickPublishDestinations = [];
    const platform = ${JSON.stringify(fields.platform ?? "pinterest")};
    const elements = {
      "quick-publish-pinterest-board": { value: "549755885175" },
      "quick-publish-subject": { value: ${JSON.stringify(fields.title)} },
      "quick-publish-link": { value: ${JSON.stringify(fields.link)} },
    };
    const document = { getElementById(id) { return elements[id] || null; } };
    function selectedQuickPublishConnection() { return { id: "conn-1", platform }; }
    function quickPublishPlatform(connection) { return connection?.platform || ""; }
    function selectedQuickPublishPlatform(connection) { return quickPublishPlatform(connection); }
    function providerLabel(value) { return value; }
    function connectionLabel(connection) { return connection.id; }
    function renderQuickPublishDestinations() {}
    ${between("function quickPublishPinLink", "function absoluteUrl")}
    ${between("function addQuickPublishDestination", "async function publishSelectedDestinations")}
    return { add: addQuickPublishDestination, destinations: () => quickPublishDestinations };
  `)(toast) as { add: () => void; destinations: () => Destination[] };
  return { ...api, toast };
}

describe("dashboard Pin destination link", () => {
  it("renders an optional Pin link field next to the Pin title", () => {
    expect(html).toContain('<label for="quick-publish-link">Pin link (optional)</label');
    expect(html).toMatch(/id="quick-publish-link"\s+type="url"\s+maxlength="2048"/);
  });

  it("adds the trimmed link to the Pinterest destination request", () => {
    const h = harness({ title: "Cat launch", link: "  https://shop.example/cats  " });
    h.add();
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.destinations()[0].request).toMatchObject({
      platform: "pinterest",
      pageId: "549755885175",
      subject: "Cat launch",
      link: "https://shop.example/cats",
    });
  });

  it("omits link when the field is empty", () => {
    const h = harness({ title: "Cat launch", link: "" });
    h.add();
    expect(Object.hasOwn(h.destinations()[0].request, "link")).toBe(false);
  });

  it.each(["shop.example/cats", "ftp://shop.example/cats", "javascript:alert(1)"])(
    "refuses a link that is not a full http(s) URL: %s",
    (link) => {
      const h = harness({ title: "Cat launch", link });
      h.add();
      expect(h.destinations()).toHaveLength(0);
      expect(h.toast).toHaveBeenCalledWith("Enter the full Pin link, starting with https://", "error");
    },
  );
});
