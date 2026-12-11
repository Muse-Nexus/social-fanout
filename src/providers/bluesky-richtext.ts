import TLDs from "tlds" with { type: "json" };

export type BlueskyLinkFacet = {
  index: { byteStart: number; byteEnd: number };
  features: Array<{ $type: "app.bsky.richtext.facet#link"; uri: string }>;
};

/** Native links only; link detection adapted from @atproto/api 0.20.34 (MIT).
 * See licenses/atproto-link-detection-MIT.txt for attribution and license.
 * No mention lookup, network access, preview fetch, or rewriting of user text.
 */
export function blueskyLinkFacets(text: string): BlueskyLinkFacet[] {
  const pattern = /(^|\s|\()((https?:\/\/[\S]+)|((?<domain>[a-z][a-z0-9]*(\.[a-z0-9]+)+)[\S]*))/gim;
  const facets: BlueskyLinkFacet[] = [];
  for (const match of text.matchAll(pattern)) {
    let uri = match[2]!;
    if (!uri.startsWith("http")) {
      const domain = match.groups?.domain;
      if (!domain || !TLDs.some(tld => domain.endsWith(`.${tld}`))) continue;
      uri = `https://${uri}`;
    }
    const start = text.indexOf(match[2]!, match.index);
    let end = start + match[2]!.length;
    if (/[.,;:!?]$/.test(uri)) { uri = uri.slice(0, -1); end--; }
    if (/\)$/.test(uri) && !uri.includes("(")) { uri = uri.slice(0, -1); end--; }
    facets.push({ index: { byteStart: Buffer.byteLength(text.slice(0, start)),
      byteEnd: Buffer.byteLength(text.slice(0, end)) },
      features: [{ $type: "app.bsky.richtext.facet#link", uri }] });
  }
  return facets;
}
