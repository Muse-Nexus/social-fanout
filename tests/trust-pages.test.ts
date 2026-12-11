import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

function repositoryFile(pathname: string): string {
  return readFileSync(join(process.cwd(), pathname), "utf8");
}

describe("public operational trust pages", () => {
  it("serves human-readable status, security, and changelog pages at clean routes", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const status = await request(app).get("/status").expect(200);
    expect(status.headers["content-type"]).toContain("text/html");
    expect(status.text).toContain("Current service status");
    expect(status.text).toContain('href="/health"');
    expect(status.text).toContain('href="/health/ready"');
    expect(status.text).toContain("Provider availability is separate");
    expect(status.text).toContain("This is not an uptime percentage or SLA");

    const security = await request(app).get("/security").expect(200);
    expect(security.headers["content-type"]).toContain("text/html");
    expect(security.text).toContain("Report a vulnerability");
    expect(security.text).toContain("Never email live secrets");
    expect(security.text).toContain("does not create a paid bug bounty");
    expect(security.text).toContain('href="/.well-known/security.txt"');

    const changelog = await request(app).get("/changelog").expect(200);
    expect(changelog.headers["content-type"]).toContain("text/html");
    expect(changelog.text).toContain("What changed—and what it means");
    expect(changelog.text).toContain("Secret-free Postman starter");
    expect(changelog.text).toContain("Threads Publishing available");
    expect(changelog.text).toContain("Instagram Publishing available");
    expect(changelog.text).toContain("Changelog is not incident history");
  });

  it("publishes a bounded RFC 9116 security contact", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/.well-known/security.txt")
      .expect(200);

    expect(response.headers["content-type"]).toMatch(/^text\/plain/);
    expect(response.headers["cache-control"]).toBe("public, max-age=3600");
    expect(response.text).toContain("Contact: mailto:hello@socialfanout.com");
    expect(response.text).toContain(
      "Canonical: https://socialfanout.com/.well-known/security.txt",
    );
    expect(response.text).toContain("Policy: https://socialfanout.com/security");
    expect(response.text).toMatch(/^Expires: 2027-08-28T00:00:00\.000Z$/m);
    expect(response.text).not.toContain("Encryption:");
  });

  it("checks only the public runtime endpoints and states their limits", () => {
    const statusPage = repositoryFile("public/status.html");
    const statusScript = repositoryFile("public/status.js");
    const securityPage = repositoryFile("public/security.html");

    expect(statusScript).toContain('endpoint: "/health"');
    expect(statusScript).toContain('endpoint: "/health/ready"');
    expect(statusScript).toContain('cache: "no-store"');
    expect(statusScript).toContain("timeoutMs = 8_000");
    expect(statusPage).toContain("fresh point-in-time checks");
    expect(statusPage).not.toContain("consented-ga4.js");
    expect(securityPage).not.toContain("consented-ga4.js");
    expect(securityPage).not.toMatch(/SOC 2 certified|ISO 27001 certified/i);
  });

  it("keeps the public source and self-hosting comparison truthful", () => {
    const comparison = repositoryFile("public/social-fanout-vs-postiz.html");
    const llmsFull = repositoryFile("public/llms-full.txt");
    const comparisonSurfaces = readdirSync(join(process.cwd(), "public"))
      .filter(
        (name) =>
          name.startsWith("social-fanout-vs-") && name.endsWith(".html"),
      )
      .map((name) => `public/${name}`);
    const publicSurfaces = [
      "README.md",
      "public/agents.html",
      "public/compare.html",
      "public/index.html",
      "public/index.md",
      "public/llms-full.txt",
      "public/llms.txt",
      ...comparisonSurfaces,
    ];
    // Internal research is kept out of the public source tree; where it is
    // present it is held to the same licence wording.
    const internalSurfaces = ["docs/market-research.md"].filter((path) =>
      existsSync(join(process.cwd(), path)),
    );

    // The source is public under AGPL-3.0 and can be self-hosted. White-label
    // and resale of the hosted service remain by written agreement.
    expect(comparison).toContain(
      "Its source is public under AGPL-3.0 and can be self-hosted",
    );
    expect(comparison).toContain(
      "hosted white-label arrangements require a written agreement",
    );
    for (const path of [...publicSurfaces, ...internalSurfaces]) {
      expect(repositoryFile(path), path).not.toMatch(
        /MIT(?:-| )licensed|MIT self-hosting|public repo and API product/i,
      );
    }
    for (const path of publicSurfaces) {
      expect(repositoryFile(path), path).not.toMatch(
        /source repository is not public|repository is private|private source|self-host(?:ed|ing)? (?:by|under|through) (?:a )?written agreements?|agreement-backed self-host|run-it-yourself/i,
      );
    }
    expect(repositoryFile("public/compare.html")).not.toContain(
      "difference is the license",
    );
    for (const path of comparisonSurfaces) {
      const page = repositoryFile(path);
      expect(page, path).not.toContain("BY WRITTEN AGREEMENT");
      if (page.includes('<td class="feat">Self-hostable</td>')) {
        expect(page, path).toMatch(
          /<td class="feat">Self-hostable<\/td><td class="col us">YES · AGPL-3\.0(?: · lightweight)?<\/td>/,
        );
      }
    }
    expect(llmsFull).toContain("public under AGPL-3.0");
    expect(llmsFull).not.toContain("MIT self-hosting");
  });

  it("makes the trust surfaces and independently approved listing reachable from the homepage", () => {
    const homepage = repositoryFile("public/index.html");

    for (const target of [
      'href="/status"',
      'href="/security"',
      'href="/changelog"',
      'href="/privacy"',
      'href="/terms"',
      'href="mailto:hello@socialfanout.com"',
      'href="/downloads/SocialFanout.postman_collection.json"',
      'href="https://www.saashub.com/social-fanout"',
    ]) {
      expect(homepage, target).toContain(target);
    }
    expect(homepage).toContain("Listed on SaaSHub");
    expect(homepage).not.toMatch(/customer reviews|five-star|5-star/i);
  });
});
