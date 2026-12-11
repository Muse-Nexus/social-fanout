import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  X_LINK_PACK_CREDITS,
  X_LINK_PACK_PRICE_CENTS,
} from "../src/lib/x-usage-store.js";

const LINKEDIN_PUBLIC_TRUTH =
  "LinkedIn member publishing is available for eligible connected profiles, with periodic reconnect when LinkedIn does not issue refresh access. LinkedIn Page publishing works for Pages administered by the connected member under Development Tier, and refreshable Page connections renew on publish; Standard Tier review is pending for unrestricted customer Page access.";

function repositoryFile(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}

// Internal documentation is kept out of the public source tree. Where it is
// present it is held to the same wording; where it is absent there is nothing
// to check.
function presentInThisTree(path: string): boolean {
  return !path.startsWith("docs/") || existsSync(join(process.cwd(), path));
}

function sliceBetween(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return source.slice(startIndex, endIndex);
}

function normalizedPublicCopy(source: string): string {
  return source
    .replace(/<[^>]*>/g, " ")
    .replace(/`/g, "")
    .replace(/\*\*/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&mdash;/g, "—")
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+([,.])/g, "$1")
    .trim();
}

describe("public commercial truth contract", () => {
  const homepage = repositoryFile("public/index.html");
  const signup = repositoryFile("public/signup.html");
  const agents = repositoryFile("public/agents.html");

  it("keeps every published X Link Pack quantity aligned with the backend", () => {
    expect(X_LINK_PACK_CREDITS).toBe(40);
    expect(X_LINK_PACK_PRICE_CENTS).toBe(1_000);

    const surfaces = [
      ["README.md", "Link Packs (40 for $10)"],
      ["public/index.html", "40 linked posts for $10"],
      ["public/signup.html", "Packs (40 linked posts for $10)"],
      ["public/index.md", "Link Packs: 40"],
      ["public/signup.md", "Link Packs (40 for $10)"],
      ["public/faq.html", "40 linked posts for $10"],
      ["public/faq.md", "Link Packs: 40 linked posts for $10"],
      ["public/social-publishing-api.html", "40 linked posts"],
      ["public/social-publishing-api.md", "40 linked posts for $10"],
      ["public/llms.txt", "40 linked posts for $10"],
      ["public/llms-full.txt", "grants 40 linked X posts"],
    ] as const;

    for (const [path, currentContract] of surfaces) {
      const text = repositoryFile(path);
      expect(text.replace(/\s+/g, " "), path).toContain(currentContract);
      expect(text, path).not.toMatch(
        /(?:Link Packs?[^\n]{0,80}(?:10 for \$10|10 linked posts for \$10)|grants 10 linked X posts)/i,
      );
    }
  });

  it("states the 7-day trial and the list-price Builder and Pro plans", () => {
    expect(homepage).toContain("Every available publishing destination");
    expect(homepage).toContain("Up to 300 destination publishes during the trial");
    expect(homepage).toContain("No card needed");
    expect(homepage.replace(/\s+/g, " ")).toContain(
      "Your keys and connected accounts are kept; nothing is deleted.",
    );
    expect(homepage).toContain('<div class="price-tag">$5.99<span>/mo</span>');
    expect(homepage).toContain('<div class="price-tag">$7.99<span>/mo</span>');
    expect(homepage).not.toMatch(/RIDEORDIE|Founder rate|\$19\b|\$49\b/);
    expect(homepage).not.toContain('<div class="plan-name">Ride or Die</div>');
    expect(homepage).not.toContain('<div class="plan-name">Free</div>');
    expect(homepage.match(/<div class="plan-name">Builder<\/div>/g)).toHaveLength(1);

    expect(signup.replace(/\s+/g, " ")).toContain(
      "Try everything free for 7 days first, with no card. After the trial, posting pauses until you pick a plan.",
    );
    expect(signup).toContain('PLAN_PRICES = { builder: "$5.99", pro: "$7.99" }');
    expect(signup).not.toContain("The $19 Builder plan for $9.99/month while active");
    expect(signup).not.toContain("RIDEORDIE applies a founder discount");
    expect(signup).not.toContain('id="plan-ride-or-die"');
  });

  // 2026-08-04: the build-notes cards are gone from the site. The rule they
  // existed to enforce is unchanged and now applies everywhere: nothing may be
  // dressed up as a customer testimonial, and anything that LOOKS like voice
  // cards must be labelled as internal notes first.
  it("labels internal notes before the cards and removes testimonial styling", () => {
    const surfaces: Array<[string, string]> = [
      ["public/index.html", homepage],
      ["public/agents.html", repositoryFile("public/agents.html")],
      [
        "public/social-publishing-api.html",
        repositoryFile("public/social-publishing-api.html"),
      ],
    ];

    for (const [name, html] of surfaces) {
      const cardsIndex = html.indexOf('<div class="voices">');
      if (cardsIndex >= 0) {
        const disclosureIndex = html.indexOf(
          "These are internal product notes, not customer testimonials.",
        );
        expect(disclosureIndex, name).toBeGreaterThanOrEqual(0);
        expect(disclosureIndex, name).toBeLessThan(cardsIndex);
        expect(html, name).toContain("Internal build notes");
      }
      expect(html, name).not.toContain("What builders say");
      expect(html, name).not.toContain("★★★★★");
      expect(html, name).not.toContain("Mark M.");
      expect(html, name).not.toContain("Sarah B.");
      expect(html, name).not.toContain("Ryan C.");
    }
  });

  it("keeps the hero outcome compact, origin low, and owned media honestly labeled", () => {
    const hero = sliceBetween(
      homepage,
      '<header class="hero"',
      "</header>",
    );
    const originNote = sliceBetween(
      homepage,
      '<aside class="origin-note"',
      "</aside>",
    );

    expect(homepage).not.toContain('<div class="replay">');
    expect(homepage).not.toContain('id="rpBody"');
    expect(homepage).not.toContain('<aside class="hero-trust"');
    expect(hero).toContain("Social publishing for AI tools and apps.");
    expect(hero).toContain("Approve one post.<br><em>Publish to the accounts you choose.</em>");
    expect(hero).toContain("Use Claude, Codex, ChatGPT Actions, OpenClaw, Hermes, or your own AI agent.");
    expect(hero).not.toMatch(/receipt|retry/i);
    expect(normalizedPublicCopy(originNote)).toContain("Built and operated by Muse Nexus");
    expect(originNote).toContain("Made in Hawai‘i");
    expect(homepage).toContain('href="/status"');
    expect(homepage).toContain('href="/security"');
    expect(homepage).toContain('href="/changelog"');
    expect(homepage).toContain('href="#open"');
    expect(originNote).not.toMatch(/trusted by|★★★★★|award-winning|customers/i);

    expect(hero).toContain("Original demo artwork, not customer posts");
    expect(hero).toContain("DEMO POSTS · NOT PUBLISHED");
    expect(homepage).toContain("Actual LinkedIn post");
    expect(homepage).toContain("https://www.linkedin.com/feed/update/urn:li:share:7515704509579333632/");
    expect(hero).not.toMatch(/6 published|1\.4s|publish\.js|connection expired/);
    const linkedinRow = sliceBetween(
      homepage,
      '<span class="platform-cell">LinkedIn',
      "</tr>",
    );
    expect(normalizedPublicCopy(linkedinRow)).toContain("Eligible member profiles.");
    expect(linkedinRow).not.toMatch(/reconnect|maintenance/i);
    expect(normalizedPublicCopy(homepage)).toContain(
      "Connection maintenance: provider credentials stay server-side and refresh only where supported. LinkedIn member connections normally need reconnecting about every 60 days",
    );
    expect(linkedinRow).toContain('state-live">Available');
    expect(linkedinRow).not.toContain('state-limited');
    const pagesRow = sliceBetween(homepage, '<span class="platform-cell">LinkedIn Pages', "</tr>");
    expect(pagesRow).toContain('state-limited">Administered Pages');
    expect(pagesRow).toContain("Broader customer Page access is not yet generally available");
    expect(pagesRow).toContain("Publish to Pages you administer");
    expect(homepage).toContain("Bluesky uses an app password");
    expect(homepage).not.toContain("One redirect per platform");
    for (const [path, surface] of [
      ["public/index.html", homepage],
      ["public/agents.html", agents],
    ] as const) {
      expect(normalizedPublicCopy(surface), path).toMatch(/refresh only where (?:supported|the provider supports it)/);
      expect(normalizedPublicCopy(surface), path).toContain(
        LINKEDIN_PUBLIC_TRUTH,
      );
      expect(surface, path).not.toContain(
        "LinkedIn requires reconnection when access expires",
      );
      expect(surface, path).not.toMatch(
        /(?:store and refresh tokens|Tokens stored and refreshed|tokens are stored and refreshed|tokens are stored encrypted and refreshed) server-side/i,
      );
    }

    const agentHero = sliceBetween(
      agents,
      '<section class="hero-bg">',
      "<!-- WORKS WITH -->",
    );
    expect(agentHero).toMatch(/x,\s*bluesky, discord/i);
    expect(agentHero).toContain("3 published");
    expect(agentHero).not.toMatch(/linkedin/i);
  });

  it("keeps member availability and the separate Pages boundary aligned across public truth surfaces", () => {
    for (const path of [
      "public/index.html",
      "public/agents.html",
      "public/social-publishing-api.html",
      "public/social-publishing-api.md",
      "public/faq.html",
      "public/faq.md",
      "public/llms.txt",
      "public/llms-full.txt",
      "public/docs/api.md",
      "public/docs/quickstart.md",
      "public/docs/agents.md",
      "README.md",
      "docs/api.md",
      "docs/status.md",
    ].filter(presentInThisTree)) {
      for (const boundary of LINKEDIN_PUBLIC_TRUTH.split(/(?<=access\.) /)) {
        expect(normalizedPublicCopy(repositoryFile(path)), path).toContain(boundary);
      }
    }
  });

  it("uses precise bounded language instead of universal publishing claims", () => {
    for (const [path, text] of [
      ["public/index.html", homepage],
      ["public/agents.html", agents],
      ["public/index.md", repositoryFile("public/index.md")],
      ["public/llms.txt", repositoryFile("public/llms.txt")],
      ["public/llms-full.txt", repositoryFile("public/llms-full.txt")],
      ["README.md", repositoryFile("README.md")],
    ] as const) {
      expect(text, path).not.toMatch(
        /every network|every feed|(?:publish|post|live|go) everywhere|let it go everywhere|logged (?:and|&) reversible/i,
      );
    }
    expect(agents, "public/agents.html").toContain("block future calls");
    expect(normalizedPublicCopy(agents), "public/agents.html").toMatch(
      /published posts|posts already published/,
    );
  });

  it("uses the qualified social preview instead of the universal legacy card", () => {
    for (const [path, text] of [
      ["public/index.html", homepage],
      ["public/signup.html", signup],
      ["public/agents.html", agents],
    ] as const) {
      expect(text, path).toContain(
        "https://socialfanout.com/og/social-publishing-api.png",
      );
      expect(text, path).not.toContain(
        '<meta property="og:image" content="https://socialfanout.com/og-image.png"',
      );
    }
  });

  it("keeps public examples and support guidance on status-aware lanes", () => {
    const quickstart = repositoryFile("public/docs/quickstart.md");
    const apiDocs = repositoryFile("public/docs/api.md");
    const homepageMedia = sliceBetween(homepage, '<section id="publishing-turnstile"', "</header>");
    const dashboard = repositoryFile("src/dashboard/ui.html");
    const mailer = repositoryFile("src/lib/mailer.ts");
    const supportPrompt = repositoryFile("src/routes/inbound-email.ts");
    const supportFacts = repositoryFile("src/lib/inbox-tools.ts");

    expect(quickstart).toContain(
      '"targets": ["bluesky", "twitter", "discord"]',
    );
    expect(homepageMedia).toContain("DEMO POSTS · NOT PUBLISHED");
    expect(homepageMedia).toContain("Original demo artwork, not customer posts");
    expect(homepage).toContain("Actual LinkedIn post");
    expect(homepageMedia).toContain("Limited/testing · not general availability");
    expect(homepageMedia).not.toMatch(/requested:|succeeded:|failed:|publish\.js|launch\.mp4/);
    expect(normalizedPublicCopy(homepage)).toContain("An accepted or unclear result is not proof that a post is live; inspect the receipt and destination.");
    expect(apiDocs).toMatch(
      /"targets": \[[\s\S]*?"bluesky"[\s\S]*?"discord"[\s\S]*?"twitter"/,
    );
    expect(
      apiDocs.match(/"targets"[\s\S]{0,220}?[}\]]/g) ?? [],
    ).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/linkedin|instagram|threads|youtube|pinterest/i),
      ]),
    );
    expect(dashboard).toContain("Available destinations through");
    expect(dashboard).toContain(
      "Connect one currently available text-first destination",
    );
    expect(dashboard).not.toContain("All destinations through");
    expect(mailer).toContain("provider access still applies");
    expect(mailer).not.toMatch(/x, linkedin, instagram/i);
    expect(supportPrompt).toContain(
      "provider approval, account permissions, and live status",
    );
    expect(supportFacts).toMatch(
      /provider approval, account permissions, and live status/i,
    );

    for (const page of [
      "social-fanout-vs-ayrshare.html",
      "social-fanout-vs-blotato.html",
      "social-fanout-vs-buffer.html",
      "social-fanout-vs-hootsuite.html",
      "social-fanout-vs-postiz.html",
    ]) {
      const source = repositoryFile(`public/${page}`);
      const examples = source.match(/"targets"[\s\S]{0,180}?[}\]]/g) ?? [];
      expect(examples.length, page).toBeGreaterThan(0);
      for (const example of examples) {
        expect(example, page).not.toMatch(
          /linkedin|instagram|threads|youtube|pinterest/i,
        );
      }
      expect(source, page).toContain(
        page === "social-fanout-vs-postiz.html"
          ? '7-day trial · Builder $5.99 · Pro $7.99 · Scale custom · <a href="/#pricing">Current pricing and offers</a>'
          : '<td class="col us">7-day trial · Builder $5.99 · Pro $7.99 · Scale custom</td>',
      );
      expect(source, page).not.toMatch(
        /RIDEORDIE|Builder (?:at )?\$19|Pro (?:at )?\$49|free tier|Free plan|free API key|mode=signup/i,
      );
      expect(source, page).toContain('href="/start"');
    }
  });

  it("keeps HTML and Markdown experiment disclosures at the same honest boundary", () => {
    const surfaces = [
      [
        "public/privacy.html",
        normalizedPublicCopy(repositoryFile("public/privacy.html")),
      ],
      [
        "public/privacy.md",
        normalizedPublicCopy(repositoryFile("public/privacy.md")),
      ],
    ] as const;
    const sharedDisclosure = [
      "Last updated: November 12, 2026",
      "Trial reminder records: when we send the reminder about your key's free trial",
      "the address it was sent to, which price it showed, whether delivery succeeded",
      "a one-way identifier derived from your email address so you don't receive this reminder",
      "To send account notices about your key. These include one reminder before your first key's free trial ends",
      "It has an unsubscribe link, and unsubscribing stops trial and upgrade reminders",
      "This reminder is separate from launch updates, which still need your opt-in",
      "Trial reminder records, including the recipient address and any unsubscribe record",
      "OAuth connection transactions are valid for ten minutes",
      "including the PKCE verifier, before provider token exchange",
      "Expired rows are deleted when a new connection starts",
      "Secure, HttpOnly, SameSite=Lax, and Path=/",
      "the landing page no longer assigns the former sf_v experiment cookie",
      "Historical copies are cleared when you revisit the homepage",
      "the landing page records a page view and clicks on signup links",
      "The signup page records a page view and a checkout-button click",
      "version, page path, displayed headline or button label, selected plan, promotion code",
      "do not include your email, post content, platform tokens, or API key",
      "the four named page-view and click events",
      "view, block, or delete sf_v at any time",
      "You may also email us to ask for deletion or restriction of acquisition-event records",
      "Acquisition experiment events are retained until we remove them during operational cleanup",
      "We do not currently claim a fixed automatic purge interval for those events",
      "we may not be able to locate an anonymous event for deletion or restriction",
    ];

    for (const [path, privacy] of surfaces) {
      for (const disclosure of sharedDisclosure) {
        expect(privacy, `${path}: ${disclosure}`).toContain(disclosure);
      }
      expect(privacy, path).not.toMatch(
        /Acquisition experiment events are retained for up to 90 days|acquisition experiment events[^.]{0,100}(?:deleted|reduced) after 90 days|deleted or reduced to aggregate counts/i,
      );
    }
  });

  it("dates competitor price checks and cites official vendor sources", () => {
    const comparisons = [
      [
        "social-fanout-vs-ayrshare.html",
        "$149 Premium / $299 Launch / Business from $599 · Enterprise custom",
        "https://www.ayrshare.com/pricing/",
        "2026-09-08",
        "September 8, 2026",
      ],
      [
        "social-fanout-vs-blotato.html",
        "$29 Starter / $97 Creator / $499 Agency · 7-day trial (API excluded)",
        "https://www.blotato.com/pricing",
        "2026-09-08",
        "September 8, 2026",
      ],
      [
        "social-fanout-vs-buffer.html",
        "Free · annual billing: Essentials $5 / Team $10 per channel/month; API included on all plans",
        "https://buffer.com/pricing",
        "2026-09-08",
        "September 8, 2026",
      ],
      [
        "social-fanout-vs-hootsuite.html",
        "Standard: 10 accounts · Professional and Advanced: unlimited accounts · Enterprise custom; see current per-user pricing",
        "https://www.hootsuite.com/plans",
        "2026-09-08",
        "September 8, 2026",
      ],
      [
        "social-fanout-vs-postiz.html",
        "Self-host free · cloud $29 / $39 / $49 / $99 monthly",
        "https://postiz.com/pricing",
        "2026-10-12",
        "September 8, 2026",
      ],
    ] as const;

    for (const [page, pricing, sources, machineDate, visibleDate] of comparisons) {
      const source = repositoryFile(`public/${page}`);
      expect(source, page).toContain(`"dateModified": "${machineDate}"`);
      expect(source, page).toContain(`Pricing checked ${visibleDate}`);
      expect(source, page).toContain(pricing);
      expect(source, page).toContain(sources);
      expect(source, page).not.toContain(
        "Compared on publicly documented capabilities, verified June 2026",
      );
    }
  });
});
