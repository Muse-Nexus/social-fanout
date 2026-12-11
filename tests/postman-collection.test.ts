import { readFileSync } from "node:fs";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

type PostmanItem = {
  name?: string;
  item?: PostmanItem[];
  request?: {
    method?: string;
    body?: { mode?: string; raw?: string };
    url?: { raw?: string };
  };
};

type PostmanCollection = {
  info?: { name?: string; schema?: string };
  item?: PostmanItem[];
  variable?: Array<{ key?: string; value?: string }>;
};

const collectionPath = new URL(
  "../postman/SocialFanout.postman_collection.json",
  import.meta.url,
);
const publicCollectionPath = new URL(
  "../public/downloads/SocialFanout.postman_collection.json",
  import.meta.url,
);
const publicQuickstartPath = new URL(
  "../public/docs/quickstart.md",
  import.meta.url,
);

function flatten(items: PostmanItem[] = []): PostmanItem[] {
  return items.flatMap((item) => [item, ...flatten(item.item)]);
}

describe("Postman collection", () => {
  const raw = readFileSync(collectionPath, "utf8");
  const publicRaw = readFileSync(publicCollectionPath, "utf8");
  const publicQuickstart = readFileSync(publicQuickstartPath, "utf8");
  const collection = JSON.parse(raw) as PostmanCollection;
  const requests = flatten(collection.item).filter((item) => item.request);

  it("uses the Postman v2.1 schema and production base URL", () => {
    expect(collection.info?.name).toBe("Social Fanout API");
    expect(collection.info?.schema).toBe(
      "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    );
    expect(collection.variable).toContainEqual(
      expect.objectContaining({
        key: "baseUrl",
        value: "https://socialfanout.com",
      }),
    );
  });

  it("contains no checked-in API key or bearer credential", () => {
    expect(collection.variable).toContainEqual(
      expect.objectContaining({ key: "apiKey", value: "" }),
    );
    expect(raw).not.toMatch(/spk_[A-Za-z0-9_-]+/);
    expect(raw).not.toMatch(/Bearer\s+[A-Za-z0-9._-]+/);
  });

  it("keeps the public download byte-identical to the reviewed source", async () => {
    expect(publicRaw).toBe(raw);

    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });
    const response = await request(app)
      .get("/downloads/SocialFanout.postman_collection.json")
      .expect(200)
      .expect("Content-Type", /application\/json/);

    expect(response.body).toEqual(collection);
  });

  it("keeps every included publish request in dry-run mode", () => {
    const publishRequests = requests.filter(
      (item) => item.request?.url?.raw === "{{baseUrl}}/v1/publish",
    );
    expect(publishRequests).toHaveLength(2);
    for (const item of publishRequests) {
      expect(item.request?.method).toBe("POST");
      expect(item.request?.body?.mode).toBe("raw");
      const body = JSON.parse(item.request?.body?.raw ?? "{}") as {
        dryRun?: boolean;
      };
      expect(body.dryRun).toBe(true);
    }
  });

  it("links the stable download and keeps public quickstart examples safe", () => {
    expect(publicQuickstart).toContain(
      "/downloads/SocialFanout.postman_collection.json",
    );
    expect(publicQuickstart.match(/"dryRun": true/g)).toHaveLength(2);
    expect(publicQuickstart).not.toContain('"dryRun": false');
  });

  it("documents only verified starter routes", () => {
    const routes = requests.map((item) => item.request?.url?.raw);
    expect(routes).toEqual(
      expect.arrayContaining([
        "{{baseUrl}}/health",
        "{{baseUrl}}/health/ready",
        "{{baseUrl}}/v1/providers",
        "{{baseUrl}}/v1/connections",
        "{{baseUrl}}/v1/accounts",
        "{{baseUrl}}/v1/connections/{{connectionId}}/targets",
        "{{baseUrl}}/v1/publish",
        "{{baseUrl}}/v1/jobs/{{jobId}}",
        "{{baseUrl}}/v1/posts/metrics?limit={{metricsLimit}}",
      ]),
    );
    expect(routes).not.toContain("{{baseUrl}}/v1/jobs");
    expect(routes).not.toContain("{{baseUrl}}/v1/posts");
  });
});
