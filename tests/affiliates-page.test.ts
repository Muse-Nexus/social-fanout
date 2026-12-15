import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BUILDER_LIST_PRICE_CENTS } from "../src/lib/billing-promotions.js";
import { createTestAdapter } from "./helpers.js";

const page = () => readFileSync(join(process.cwd(), "public", "affiliates.html"), "utf8");

describe("affiliate program page", () => {
  it("is served on its canonical path and listed in the sitemap", async () => {
    const server = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
    const response = await request(server).get("/affiliates").expect(200);
    expect(response.text).toContain('<link rel="canonical" href="https://socialfanout.com/affiliates"');
    expect(readFileSync(join(process.cwd(), "public", "sitemap.xml"), "utf8")).toContain(
      "<loc>https://socialfanout.com/affiliates</loc>",
    );
  });

  it("states earnings that match the list price", () => {
    const html = page();
    const monthly = (BUILDER_LIST_PRICE_CENTS * 0.4) / 100;
    const yearly = monthly * 12;
    expect(html).toContain(`$${(BUILDER_LIST_PRICE_CENTS / 100).toFixed(2)} a month`);
    expect(html).toContain(`about $${monthly.toFixed(2)}`);
    expect(html).toContain(`about $${yearly.toFixed(2)}`);
  });

  it("requires disclosure and makes no income promise", () => {
    const html = page();
    expect(html).toContain("Say that you earn a commission, every time");
    expect(html).not.toMatch(/guarantee|passive income|unlimited earnings/i);
  });
});
