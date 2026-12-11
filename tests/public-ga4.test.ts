import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

function repositoryFile(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}

const analyticsScript = repositoryFile("public/consented-ga4.js");

function runAnalyticsScript(options: {
  consent: "granted" | "denied" | null;
  pathname?: string;
  search?: string;
  hostname?: string;
}) {
  const dataLayer: unknown[] = [];
  const loadedScripts: Array<{ id?: string; src?: string }> = [];
  const pathname = options.pathname ?? "/signup";
  const search = options.search ?? "";
  const hostname = options.hostname ?? "socialfanout.com";
  const windowObject: Record<string, unknown> = {
    dataLayer,
    location: {
      href: `https://${hostname}${pathname}${search}`,
      origin: `https://${hostname}`,
      hostname,
      pathname,
    },
    localStorage: {
      getItem: () => options.consent ? JSON.stringify({ choice: options.consent, at: Date.now() }) : null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  };
  windowObject.window = windowObject;
  const documentObject = {
    referrer: "https://checkout.stripe.com/c/pay/cs_live_private?key=secret",
    title: "Get Started - socialfanout.com",
    readyState: "loading",
    addEventListener: () => undefined,
    getElementById: () => null,
    createElement: () => ({}) as { id?: string; src?: string },
    head: {
      appendChild: (element: { id?: string; src?: string }) => {
        loadedScripts.push(element);
      },
    },
  };

  runInNewContext(analyticsScript, {
    Date,
    URL,
    document: documentObject,
    window: windowObject,
  });

  const calls = dataLayer.map((entry) =>
    Array.from(entry as ArrayLike<unknown>),
  );
  return { calls, loadedScripts, windowObject };
}

describe("consent-gated public GA4 contract", () => {
  const script = analyticsScript;
  const marketingPages = [
    "public/index.html",
    "public/agents.html",
    "public/compare.html",
    "public/faq.html",
    "public/signup.html",
    "public/social-publishing-api.html",
    "public/social-fanout-vs-ayrshare.html",
    "public/social-fanout-vs-blotato.html",
    "public/social-fanout-vs-buffer.html",
    "public/social-fanout-vs-hootsuite.html",
    "public/social-fanout-vs-postiz.html",
  ];

  it("loads only on explicit public marketing and signup surfaces", () => {
    for (const path of marketingPages) {
      expect(repositoryFile(path), path).toContain(
        '<script src="/consented-ga4.js" defer></script>',
      );
    }

    for (const path of [
      "public/login.html",
      "public/privacy.html",
      "public/terms.html",
      "src/dashboard/ui.html",
    ]) {
      expect(repositoryFile(path), path).toContain("consented-ga4.js");
    }
  });

  it("denies every Google consent signal by default and grants analytics only", () => {
    expect(script).toContain('var MEASUREMENT_ID = "G-4T157CM4K3"');
    expect(script).toMatch(/ad_storage:\s*"denied"/);
    expect(script).toMatch(/ad_user_data:\s*"denied"/);
    expect(script).toMatch(/ad_personalization:\s*"denied"/);
    expect(script).toMatch(/analytics_storage:\s*"denied"/);
    expect(script).toContain('analytics_storage: "granted"');
    expect(script).toContain("allow_google_signals: false");
    expect(script).toContain("allow_ad_personalization_signals: false");

    const undecided = runAnalyticsScript({ consent: null });
    expect(undecided.loadedScripts).toHaveLength(0);
    expect(undecided.calls[0]).toEqual([
      "consent",
      "default",
      {
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied",
        analytics_storage: "denied",
        functionality_storage: "denied",
        personalization_storage: "denied",
        security_storage: "denied",
      },
    ]);
  });

  it("sends manual page views without client-side conversion claims or identifiers", () => {
    expect(script).toContain("send_page_view: false");
    expect(script).toContain('"event", "page_view"');
    expect(script).not.toMatch(
      /"event",\s*"(?:purchase|sign_up|generate_lead)"/,
    );
    expect(script).not.toContain('"session_id"');
    expect(script).not.toContain('"email"');
    expect(script).toContain('"utm_source"');
    expect(script).toContain('"gclid"');

    const granted = runAnalyticsScript({
      consent: "granted",
      search:
        "?utm_source=partner&gclid=abc&email=person%40example.com&session_id=secret",
    });
    expect(granted.loadedScripts).toEqual([
      expect.objectContaining({
        id: "socialfanout-google-tag",
        src: "https://www.googletagmanager.com/gtag/js?id=G-4T157CM4K3",
      }),
    ]);
    const pageView = granted.calls.find(
      (call) => call[0] === "event" && call[1] === "page_view",
    );
    expect(pageView?.[2]).toMatchObject({
      page_location:
        "https://socialfanout.com/signup?utm_source=partner&gclid=abc",
      page_path: "/signup",
      page_referrer: "https://checkout.stripe.com/",
    });

    const dashboard = runAnalyticsScript({
      consent: "granted",
      pathname: "/dashboard",
    });
    expect(dashboard.loadedScripts).toHaveLength(0);
    expect(dashboard.calls.filter(call => call[0] === "event")).toHaveLength(0);
  });

  it("measures only on the hosted site, never on another host serving these pages", () => {
    const hostedWww = runAnalyticsScript({
      consent: "granted",
      hostname: "www.socialfanout.com",
    });
    expect(hostedWww.loadedScripts).toHaveLength(1);

    for (const hostname of [
      "localhost",
      "social.example.org",
      "socialfanout.com.example.org",
      "notsocialfanout.com",
      "preview.socialfanout.com",
    ]) {
      const elsewhere = runAnalyticsScript({ consent: "granted", hostname });
      expect(elsewhere.loadedScripts, hostname).toHaveLength(0);
      expect(
        elsewhere.calls.filter((call) => call[0] === "event"),
        hostname,
      ).toHaveLength(0);
      expect(elsewhere.windowObject["ga-disable-G-4T157CM4K3"], hostname).toBe(true);
    }
  });

  it("repairs homepage social metadata and links back to Muse Nexus", () => {
    const homepage = repositoryFile("public/index.html");
    expect(homepage).toContain(
      '<meta property="og:title" content="Social Publishing for AI Agents &amp; Apps | Social Fanout" />',
    );
    expect(homepage).toMatch(/<meta\s+property="og:description"/);
    expect(homepage).toContain('href="https://musenexus.studio/"');
  });

  it("discloses the consent control and customer-content boundary", () => {
    for (const path of ["public/privacy.html", "public/privacy.md"]) {
      const privacy = repositoryFile(path);
      expect(privacy, path).toContain("Consent-gated Google Analytics");
      expect(privacy, path).toContain(
        "socialfanout_optional_measurement_consent_v3",
      );
      expect(privacy, path).toContain("dashboard activity");
      expect(privacy, path).toContain("Advertising signals remain denied");
    }
  });
});
