import { describe, expect, it } from "vitest";
import {
  normalizeAttribution,
  normalizeCampaignAttribution,
} from "../src/lib/attribution.js";

describe("campaign attribution", () => {
  it("keeps known campaign and click-reference fields only", () => {
    expect(
      normalizeAttribution({
        utm_source: " openai ",
        utm_medium: "cpc",
        oppref: "gAAAAAb123",
        gclid: "google-click",
        unknown: "drop-me",
      }),
    ).toEqual({
      utm_source: "openai",
      utm_medium: "cpc",
      oppref: "gAAAAAb123",
      gclid: "google-click",
    });
  });

  it("ignores malformed attribution payloads", () => {
    expect(normalizeAttribution(null)).toEqual({});
    expect(normalizeAttribution("utm_source=openai")).toEqual({});
    expect(normalizeAttribution({ utm_source: 123 })).toEqual({});
  });

  it("repairs the missing ref only for the reviewed OpenAI Ride or Die click", () => {
    const attribution = {
      utm_source: "openai",
      utm_medium: "cpc",
      utm_campaign: "ride_or_die_pilot",
      utm_content: "one_call_receipts",
      oppref: "gAAAAAb123",
    };

    expect(
      normalizeCampaignAttribution(attribution, {
        plan: "builder",
        promotion: "RIDEORDIE",
      }),
    ).toEqual({ ...attribution, ref: "rod1" });
    expect(
      normalizeCampaignAttribution(attribution, {
        plan: "builder",
        promotion: "OTHER",
      }),
    ).toEqual(attribution);
  });
});
