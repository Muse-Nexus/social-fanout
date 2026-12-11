import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { validateTwitterText } from "../src/lib/twitter-text-validation.js";
import { PUBLISHING_CONTRACTS } from "../src/providers/publishing-capabilities.js";

const cases = [
  { name: "empty", text: "", weight: 0, valid: false },
  { name: "blank", text: " \n\t", weight: 3, valid: false },
  { name: "ASCII boundary", text: "a".repeat(280), weight: 280, valid: true },
  { name: "ASCII overflow", text: "a".repeat(281), weight: 281, valid: false },
  { name: "CJK boundary", text: "漢".repeat(140), weight: 280, valid: true },
  { name: "CJK overflow", text: "漢".repeat(141), weight: 282, valid: false },
  { name: "emoji boundary", text: "👾".repeat(140), weight: 280, valid: true },
  { name: "emoji overflow", text: "👾".repeat(141), weight: 282, valid: false },
  { name: "skin-tone emoji", text: "🙋🏽".repeat(140), weight: 280, valid: true },
  { name: "ZWJ profession", text: "👨‍🎤".repeat(140), weight: 280, valid: true },
  { name: "family emoji", text: "👨‍👩‍👧‍👦".repeat(140), weight: 280, valid: true },
  { name: "emoji and ASCII boundary", text: "a".repeat(278) + "👩🏽‍💻", weight: 280, valid: true },
  { name: "long URL", text: "https://example.com/" + "x".repeat(500), weight: 23, valid: true },
  { name: "short URL", text: "https://x.com", weight: 23, valid: true },
  { name: "URL boundary", text: "a".repeat(256) + " https://example.com/" + "x".repeat(500), weight: 280, valid: true },
  { name: "URL overflow", text: "a".repeat(257) + " https://example.com/" + "x".repeat(500), weight: 281, valid: false },
  { name: "two URLs", text: "https://example.com https://example.org", weight: 47, valid: true },
  { name: "URL trailing punctuation", text: "(https://example.com).", weight: 26, valid: true },
  { name: "NFC accents", text: "é".repeat(280), weight: 280, valid: true },
  { name: "NFD accents", text: "e\u0301".repeat(280), weight: 280, valid: true },
  { name: "mentions and hashtags", text: "@someone #topic", weight: 15, valid: true },
  { name: "invalid codepoint", text: "hello\uFFFE", weight: 7, valid: false },
];

describe("shared X weighted text validation", () => {
  it.each(cases)("uses official parsing for $name", ({ text, weight, valid }) => {
    expect(validateTwitterText(text)).toMatchObject({ valid, weightedLength: weight, max: 280, remaining: 280 - weight });
  });

  it("returns actionable errors without truncating the input", () => {
    const text = "漢".repeat(141);
    expect(validateTwitterText(text)).toMatchObject({
      code: "twitter_text_too_long",
      message: "X text exceeds 280 weighted characters (282/280). Shorten it by 2.",
    });
    expect(text).toHaveLength(141);
    expect(validateTwitterText(" \n").code).toBe("twitter_text_required");
    expect(validateTwitterText("a\uFFFE").code).toBe("twitter_text_invalid");
    expect(validateTwitterText("hello")).toMatchObject({ code: null, message: null });
  });

  it("declares weighted X characters rather than UTF-16 code units", () => {
    expect(PUBLISHING_CONTRACTS.twitter[0]?.textLimit).toEqual({ max: 280, unit: "twitter_weighted_characters" });
    expect(PUBLISHING_CONTRACTS.twilio[0]?.textLimit?.unit).toBe("utf16_code_units");
  });

  it("ships a browser bundle that exactly matches server results without network or Node globals", () => {
    const context = {} as { SFXText: { validateTwitterText: typeof validateTwitterText } };
    runInNewContext(readFileSync(new URL("../public/x-text-validation.js", import.meta.url), "utf8"), context, { timeout: 1000 });
    for (const { text } of cases) {
      expect(JSON.parse(JSON.stringify(context.SFXText.validateTwitterText(text)))).toEqual(validateTwitterText(text));
    }
  });
});
