import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const browserScript = readFileSync(
  join(process.cwd(), "public/attribution.js"),
  "utf8",
);

function captureAttribution(search: string): Record<string, string> {
  const stored = new Map<string, string>([["socialfanout_optional_measurement_consent_v3", JSON.stringify({ choice: "granted", at: Date.now() })]]);
  const window: {
    SFAttribution?: { get: () => Record<string, string> };
  } = {};

  runInNewContext(browserScript, {
    URL,
    URLSearchParams,
    document: { referrer: "" },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    },
    location: {
      hostname: "socialfanout.com",
      pathname: "/signup",
      search,
    },
    window,
  });

  return window.SFAttribution?.get() ?? {};
}

function captureVisits(
  visits: Array<{ pathname: string; search: string; referrer: string }>,
): Record<string, string>[] {
  const stored = new Map<string, string>([["socialfanout_optional_measurement_consent_v3", JSON.stringify({ choice: "granted", at: Date.now() })]]);
  return visits.map((visit) => {
    const window: {
      SFAttribution?: { get: () => Record<string, string> };
    } = {};
    runInNewContext(browserScript, {
      URL,
      URLSearchParams,
      document: { referrer: visit.referrer },
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
      location: {
        hostname: "socialfanout.com",
        pathname: visit.pathname,
        search: visit.search,
      },
      window,
    });
    return window.SFAttribution?.get() ?? {};
  });
}

describe("browser campaign attribution", () => {
  const reviewedCampaign =
    "?plan=builder&promo=RIDEORDIE&utm_source=openai&utm_medium=cpc" +
    "&utm_campaign=ride_or_die_pilot&utm_content=one_call_receipts" +
    "&oppref=gAAAAAb123";

  it("repairs ref=rod1 when the reviewed OpenAI click omits it", () => {
    expect(captureAttribution(reviewedCampaign)).toMatchObject({
      utm_source: "openai",
      oppref: "gAAAAAb123",
      ref: "rod1",
    });
  });

  it("does not infer a ref for a different promotion", () => {
    expect(
      captureAttribution(reviewedCampaign.replace("RIDEORDIE", "OTHER")),
    ).not.toHaveProperty("ref");
  });

  it("preserves an explicit campaign ref", () => {
    expect(captureAttribution(`${reviewedCampaign}&ref=explicit`)).toMatchObject({
      ref: "explicit",
    });
  });

  it("persists the canonical directory campaign and stripped referrer host", () => {
    const [landing, signup] = captureVisits([
      {
        pathname: "/signup",
        search:
          "?utm_source=g2&utm_medium=directory" +
          "&utm_campaign=portfolio_listing_baseline_2026q3" +
          "&utm_content=socialfanout",
        referrer: "https://www.g2.com/products/social-fanout?tracking=private",
      },
      { pathname: "/faq", search: "", referrer: "https://socialfanout.com/" },
    ]);

    const expected = {
      utm_source: "g2",
      utm_medium: "directory",
      utm_campaign: "portfolio_listing_baseline_2026q3",
      utm_content: "socialfanout",
      landing_path: "/signup",
      referrer_host: "www.g2.com",
    };
    expect(landing).toMatchObject(expected);
    expect(signup).toMatchObject(expected);
    expect(JSON.stringify(signup)).not.toContain("tracking=private");
  });
});

type FakeLink = {
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
};

function makeLink(initialHref: string): FakeLink {
  const attrs = new Map<string, string>([["href", initialHref]]);
  return {
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => attrs.set(name, value),
  };
}

function decorateOnLanding(search: string, hrefs: string[]): string[] {
  const stored = new Map<string, string>([["socialfanout_optional_measurement_consent_v3", JSON.stringify({ choice: "granted", at: Date.now() })]]);
  const links = hrefs.map(makeLink);

  runInNewContext(browserScript, {
    URL,
    URLSearchParams,
    document: {
      referrer: "",
      readyState: "complete",
      querySelectorAll: (selector: string) => {
        expect(selector).toContain('a[href^="/login.html?mode=signup"]');
        return links;
      },
    },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    },
    location: {
      hostname: "socialfanout.com",
      origin: "https://socialfanout.com",
      pathname: "/social-publishing-api",
      search,
    },
    window: {},
  });

  return links.map((link) => link.getAttribute("href") ?? "");
}

describe("signup CTA decoration on landing pages", () => {
  const organicCta =
    "/signup?ref=developer-api&utm_source=organic&utm_medium=seo" +
    "&utm_campaign=social_publishing_api";
  const paidLanding =
    "?ref=rdt1&utm_source=reddit&utm_medium=cpc&utm_campaign=sf_dev_intent";

  it("lets a paid visit override the baked-in organic defaults", () => {
    const [href] = decorateOnLanding(paidLanding, [organicCta]);
    const params = new URL(href, "https://socialfanout.com").searchParams;

    expect(params.get("ref")).toBe("rdt1");
    expect(params.get("utm_source")).toBe("reddit");
    expect(params.get("utm_medium")).toBe("cpc");
    expect(params.get("utm_campaign")).toBe("sf_dev_intent");
  });

  it("preserves plan and promo intent while fixing attribution", () => {
    const builderCta =
      "/signup?plan=builder&promo=RIDEORDIE&ref=developer-api" +
      "&utm_source=organic&utm_medium=seo&utm_campaign=social_publishing_api";
    const [href] = decorateOnLanding(paidLanding, [builderCta]);
    const params = new URL(href, "https://socialfanout.com").searchParams;

    expect(params.get("plan")).toBe("builder");
    expect(params.get("promo")).toBe("RIDEORDIE");
    expect(params.get("ref")).toBe("rdt1");
    expect(params.get("utm_source")).toBe("reddit");
  });

  it("carries campaign attribution into the /start trial setup", () => {
    const [href] = decorateOnLanding(paidLanding, ["/start?ref=developer-api"]);
    const target = new URL(href, "https://socialfanout.com");

    expect(target.pathname).toBe("/start");
    expect(target.searchParams.get("ref")).toBe("rdt1");
    expect(target.searchParams.get("utm_source")).toBe("reddit");
  });

  it("carries campaign attribution directly into free account signup", () => {
    const [href] = decorateOnLanding(paidLanding, [
      "/login.html?mode=signup&ref=developer-api&utm_source=organic",
    ]);
    const target = new URL(href, "https://socialfanout.com");

    expect(target.pathname).toBe("/login.html");
    expect(target.searchParams.get("mode")).toBe("signup");
    expect(target.searchParams.get("ref")).toBe("rdt1");
    expect(target.searchParams.get("utm_source")).toBe("reddit");
    expect(target.searchParams.get("utm_campaign")).toBe("sf_dev_intent");
    expect(target.searchParams.has("plan")).toBe(false);
  });

  it("leaves organic defaults untouched for untagged visitors", () => {
    const [href] = decorateOnLanding("", [organicCta]);
    expect(href).toBe(organicCta);
  });
});
