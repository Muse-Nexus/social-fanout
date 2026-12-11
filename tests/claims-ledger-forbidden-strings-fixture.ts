// Literal strings from the public claims ledger's forbidden_strings list.
//
// The truth scan checks the pages that posts, bios and directory listings link
// to. It is literal, so a negated sentence ("does not ...") still counts as a
// hit, and a word that merely contains a string ("many platform types"
// contains "any platform") counts too. Those pages must not contain any of
// these strings in any letter case.
//
// The list is not secret. Ledger entries about private or personal matters
// are left out of the repository on purpose; do not add them here. Case
// variants the ledger lists separately ("everywhere" and "Everywhere") appear
// once, because the scan ignores case.
export const CLAIMS_LEDGER_FORBIDDEN_STRINGS: readonly string[] = [
  "$9.99",
  "$11.99",
  "$119.90",
  "10 linked posts",
  "10 for $10",
  "everywhere",
  "every platform",
  "all platforms",
  "all social networks",
  "any platform",
  "unlimited",
  "free forever",
  "forever",
  "lifetime",
  "auto-reply",
  "auto-replies",
  "autoreply",
  "auto reply",
  "automated DMs",
  "AI replies",
  "open white-label",
  "remote MCP",
  "hosted MCP",
  "npm install socialfanout-mcp",
  "socialfanout-mcp@0.1.1",
  "SMS",
  "carousel",
  "Stories",
  "guaranteed",
  "trusted by",
  "★",
  "5-star",
  "YouTube uploads available",
  "Pinterest scheduling",
  "TikTok comments",
  "ride-or-die-everywhere.png",
  "ride-or-die-months.png",
  "ride-or-die-proof.png",
  "og-image.jpg",
  "og-image.png",
  "og/landing.png",
  "og/compare.png",
  "og/docs.png",
];

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  shy: "",
  hyphen: "-",
  dash: "-",
  ndash: "-",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  hellip: "\u2026",
  middot: "\u00b7",
  star: "\u2606",
  starf: "\u2605",
  bigstar: "\u2605",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, body: string) => {
    if (body[0] === "#") {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });
}

/** Hyphen look-alikes become "-", space look-alikes become " ", and invisible
 * characters are removed, so "self&#8209;host" or "any&nbsp;platform" still
 * reads as the forbidden phrase it renders as. */
function foldLookalikes(text: string): string {
  return text
    .replace(/[\u2010-\u2013]/g, "-")
    .replace(/[\u00a0\u2007\u202f]/g, " ")
    .replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "");
}

/** Roughly what a reader (or a search engine) sees: tags, comments, styles and
 * non-JSON-LD scripts dropped, Markdown emphasis markers dropped, entities
 * decoded, look-alike characters folded and whitespace collapsed. A phrase
 * split across a hard line wrap, an inline tag or an entity is caught here. */
function renderedText(text: string): string {
  const withoutCode = text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_block, attributes: string, body: string) =>
      /application\/ld\+json/i.test(attributes) ? ` ${body} ` : " ",
    );
  return foldLookalikes(decodeEntities(withoutCode.replace(/<[^>]*>/g, "")))
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ");
}

/** The raw source with entities decoded and whitespace collapsed, so a phrase
 * wrapped across lines inside an attribute (a meta description, alt text or
 * JSON-LD string) is still caught. */
function collapsedSource(text: string): string {
  return foldLookalikes(decodeEntities(text)).replace(/\s+/g, " ");
}

function occurrences(view: string, needle: string): number[] {
  const lower = view.toLowerCase();
  const found: number[] = [];
  for (
    let index = lower.indexOf(needle);
    index !== -1;
    index = lower.indexOf(needle, index + 1)
  ) {
    found.push(index);
  }
  return found;
}

/**
 * Every forbidden string in `text`, ignoring case, with nearby context.
 *
 * The text is checked three ways: as raw source, as collapsed source, and as
 * rendered text. For each forbidden string the view with the most matches is
 * reported, so one occurrence that all three views see is reported once.
 */
export function claimsLedgerHits(text: string): string[] {
  const views = [text, collapsedSource(text), renderedText(text)];
  const hits: string[] = [];
  for (const literal of CLAIMS_LEDGER_FORBIDDEN_STRINGS) {
    const needle = literal.toLowerCase();
    let best = { view: text, found: [] as number[] };
    for (const view of views) {
      const found = occurrences(view, needle);
      if (found.length > best.found.length) best = { view, found };
    }
    for (const index of best.found) {
      const context = best.view
        .slice(Math.max(0, index - 40), index + needle.length + 40)
        .replace(/\s+/g, " ");
      hits.push(`"${literal}" in "…${context}…"`);
    }
  }
  return hits;
}
