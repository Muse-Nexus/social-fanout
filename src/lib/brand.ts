// Single source of truth for brand identity. Swap these values and the product
// rebrands across every surface that reads from here.
//
// NOTE: external machine contracts — MCP tool names (`postfizz_*`) and env var
// names (`POSTFIZZ_API_*`) — are intentionally NOT derived from this, because
// renaming them would break existing integrations. Change those deliberately.

export const BRAND = {
  /** Full product/company name, e.g. headers, prose, email sign-off. */
  name: "Social Fanout",
  /** Short form for product-name and compact UI labels. */
  shortName: "Fanout",
  /** Bare domain. */
  domain: "socialfanout.com",
  /** Canonical site origin (no trailing slash). */
  url: "https://socialfanout.com",
  /** API documentation URL. */
  docsUrl: "https://socialfanout.com/docs/api.md",
  /** Public support / inbound mailbox. */
  supportEmail: "hello@socialfanout.com",
} as const;
