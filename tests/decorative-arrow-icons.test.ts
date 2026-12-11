import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Decorative external/forward arrows must not depend on a system font glyph.
describe("font-independent decorative arrow icons", () => {
  it.each([
    ["public/index.html", "public/inked.css", 8],
    ["public/publishing.html", "public/publishing.css", 11],
  ] as const)("renders accessible vector arrows in %s", (page, stylesheet, count) => {
    const html = readFileSync(page, "utf8");
    expect(html).not.toContain("\u2197");
    const arrows = html.match(/<svg class="arrow-icon"[^>]*>[\s\S]*?<\/svg>/g) || [];
    expect(arrows).toHaveLength(count);
    for (const arrow of arrows) {
      expect(arrow).toContain('aria-hidden="true"');
      expect(arrow).toContain('focusable="false"');
      expect(arrow).toContain('width="1em" height="1em"');
      expect(arrow).toContain('stroke="currentColor"');
      expect(arrow).toContain('fill="none"');
      expect(arrow).toContain('<path d="M6 18 18 6M6 6h12v12"/>');
      expect(arrow).not.toContain("<text");
    }
    expect(readFileSync(stylesheet, "utf8")).toContain(".arrow-icon{display:inline-block;width:1em;height:1em;flex:none;vertical-align:-.12em}");
  });
});
