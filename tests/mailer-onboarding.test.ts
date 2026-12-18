import { describe, expect, it } from "vitest";
import { renderKeyDeliveryEmail } from "../src/lib/mailer.js";

describe("key delivery onboarding", () => {
  it("explains the trial, guided first fan-out, the pause after it, and the list-price plans", () => {
    const rendered = renderKeyDeliveryEmail({
      email: "builder@example.com",
      apiKey: "spk_test_only",
      keyName: "Default",
      plan: "free",
      dashboardUrl: "https://socialfanout.com/dashboard",
      trialExpiresAt: "2026-08-03T00:00:00.000Z",
    });
    const both = `${rendered.text}\n${rendered.html}`;
    // A new account's key is on the 7-day trial, so the email must not call it Free.
    expect(rendered.subject).toBe("Your Social Fanout trial API key");
    expect(rendered.text).toContain("Your trial API key (Default):");
    expect(both).not.toMatch(/Free<\/strong> API key|Your Free API key/);

    expect(rendered.text).toContain(
      "Your 7-day trial is live: every available destination, comments and messages, and up to 300 posts through",
    );
    expect(rendered.text).toContain(
      "After that, posting pauses until you pick a plan. Your key and connected accounts stay.",
    );
    expect(rendered.text).toContain(
      "Keep going after the trial with Builder ($5.99/month) or Pro with comments and messages ($7.99/month):",
    );
    expect(rendered.text).toContain("Connect two available destinations");
    expect(rendered.text).toContain(
      "https://socialfanout.com/signup?ref=g1-welcome",
    );
    expect(rendered.html).toContain(
      'href="https://socialfanout.com/signup?ref=g1-welcome"',
    );
    // The retired founder code and the old Free allowance are gone.
    expect(both).not.toContain("RIDEORDIE");
    expect(both).not.toContain("Ride or Die");
    expect(both).not.toContain("continues on Free");
    expect(both).not.toContain("100 publishes");
    expect(both).not.toContain("ref=rod1");
    expect(rendered.html).toContain("Your 7-day trial is live.");
    expect(rendered.html).toContain(
      "After that, posting pauses until you pick a plan. Your key and connected accounts stay.",
    );
    expect(rendered.html).toContain("keep going with Builder for $5.99/month</a>, or Pro with comments and messages for $7.99/month.");
    expect(rendered.html).toContain("Start guided setup");
    expect(rendered.html).toContain("#ff6f61");
    expect(rendered.html).toContain("#2fb7a8");
  });

  it("does not pitch the trial upgrade to an existing paid key", () => {
    const rendered = renderKeyDeliveryEmail({
      email: "paid@example.com",
      apiKey: "spk_paid_test_only",
      keyName: "Paid",
      plan: "builder",
    });

    expect(rendered.subject).toBe("Your Social Fanout Builder API key");
    expect(rendered.text).not.toContain("RIDEORDIE");
    expect(rendered.text).not.toContain("ref=g1-welcome");
    expect(rendered.html).not.toContain("keep going with Builder for $5.99/month");
    expect(rendered.text).not.toContain("posting pauses");
    expect(rendered.text).toContain("Get to your first receipt");
  });
});

describe("comp offer sign-off", () => {
  it("uses the founder's name only when this instance is socialfanout.com, and honours EMAIL_SIGNOFF", async () => {
    const { compOfferSignoff, renderCompOfferEmail } = await import("../src/lib/mailer.js");
    const saved = { sign: process.env.EMAIL_SIGNOFF, base: process.env.PUBLIC_BASE_URL };
    delete process.env.EMAIL_SIGNOFF;
    try {
      process.env.PUBLIC_BASE_URL = "https://socialfanout.com";
      expect(compOfferSignoff().name).toBe("Mark, Social Fanout");
      process.env.PUBLIC_BASE_URL = "https://posts.example.org";
      expect(compOfferSignoff().name).toBe("The Social Fanout team");
      delete process.env.PUBLIC_BASE_URL;
      expect(compOfferSignoff().name).toBe("The Social Fanout team");
      // A self-hosted copy whose email links fall back to the hosted dashboard
      // still must not sign as the founder or speak in his voice.
      const selfHosted = renderCompOfferEmail({
        email: "builder@example.com",
        apiKey: "spk_test_only",
        keyName: "Default",
        plan: "builder",
        dashboardUrl: "https://socialfanout.com/dashboard",
      });
      const both = `${selfHosted.text}\n${selfHosted.html}`;
      expect(both).not.toContain("Mark");
      expect(both).not.toContain("I read every one");
      expect(both).toContain("Reply and tell us what you're building.");
      process.env.EMAIL_SIGNOFF = "Sam at Example";
      expect(compOfferSignoff().name).toBe("Sam at Example");
    } finally {
      if (saved.sign === undefined) delete process.env.EMAIL_SIGNOFF;
      else process.env.EMAIL_SIGNOFF = saved.sign;
      if (saved.base === undefined) delete process.env.PUBLIC_BASE_URL;
      else process.env.PUBLIC_BASE_URL = saved.base;
    }
  });
});
