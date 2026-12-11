import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  createBlueskyProvider,
  createInstagramCommentsProvider,
  createProviderRegistry,
  createRegistryAdapter,
} from "../src/providers/index.js";
import { createTestAdapter } from "./helpers.js";

const schemaPath = join(
  process.cwd(),
  "public/downloads/socialfanout-chatgpt-action.openapi.json",
);

function actionSchema(): Record<string, any> {
  return JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, any>;
}

describe("ChatGPT Action schema", () => {
  it("exposes only safe connection discovery and the existing fan-out publish contract", () => {
    const schema = actionSchema();
    expect(schema.openapi).toBe("3.1.0");
    expect(schema.servers).toEqual([{ url: "https://socialfanout.com" }]);
    expect(Object.keys(schema.paths)).toEqual([
      "/v1/publishing/connections",
      "/v1/publish",
    ]);
    expect(
      schema.paths["/v1/publishing/connections"].get.operationId,
    ).toBe(
      "listSocialFanoutPublishingConnections",
    );
    expect(schema.components.securitySchemes.SocialFanoutApiKey).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
  });

  it("makes live publishing consequential and dry-run-first", () => {
    const schema = actionSchema();
    const operation = schema.paths["/v1/publish"].post;
    const body =
      operation.requestBody.content["application/json"].schema as Record<
        string,
        any
      >;

    expect(operation["x-openai-isConsequential"]).toBe(true);
    expect(operation.description).toContain(
      "only after the user reviews the content, destinations, and schedule and explicitly confirms",
    );
    expect(body.required).toEqual(["text", "targets", "dryRun"]);
    expect(body.properties.dryRun).toMatchObject({
      type: "boolean",
      default: true,
    });
    expect(body.properties.targets.items.required).toEqual([
      "platform",
      "accountId",
    ]);
    expect(operation.description).toContain("fix or reconnect if needed");
    expect(
      schema.components.schemas.FanoutResponse.properties.results.items
        .properties.providerPostId.type,
    ).toEqual(["string", "null"]);
  });

  it("documents retained video recovery without adding request tools or automatic resend", () => {
    const schema=actionSchema(), operation=schema.paths["/v1/publish"].post;
    expect(operation.description).toContain("Never resend accepted or unconfirmed Facebook video");
    expect(operation.responses["202"].content["application/json"].schema.$ref).toBe("#/components/schemas/FanoutResponse");
    const response=schema.components.schemas.FanoutResponse.properties;
    expect(response.automaticRetryAllowed.const).toBe(false);
    for(const name of ["pending","scheduled","canceled"])expect(response.summary.properties[name].type).toBe("integer");
    expect(response.commandStatus.enum).toEqual(["existing"]);
  });

  it("keeps operation descriptions and summaries within the GPT Action limit", () => {
    // https://developers.openai.com/api/docs/actions/production
    const schema = actionSchema();
    for (const [path, operations] of Object.entries(schema.paths)) {
      for (const [method, operation] of Object.entries(
        operations as Record<string, Record<string, unknown>>,
      )) {
        for (const field of ["description", "summary"]) {
          const value = operation[field];
          expect(typeof value, `${method} ${path} ${field}`).toBe("string");
          expect(
            String(value).length,
            `${method} ${path} ${field}`,
          ).toBeLessThanOrEqual(300);
        }
      }
    }
  });

  it("offers only the currently available social destinations", () => {
    const schema = actionSchema();
    const platforms =
      schema.paths["/v1/publish"].post.requestBody.content["application/json"]
        .schema.properties.targets.items.properties.platform.enum;
    expect(platforms).toEqual([
      "instagram",
      "threads",
      "facebook",
      "tiktok",
      "twitter",
      "reddit",
      "bluesky",
      "discord",
    ]);
    const listed = schema.paths["/v1/publishing/connections"].get.responses["200"].content["application/json"]
      .schema.properties.connections.items.properties.publishPlatforms.items.enum;
    expect(listed).toEqual([...platforms, "linkedin"]);
    expect(JSON.stringify(platforms)).not.toMatch(
      /linkedin|pinterest|youtube|email/i,
    );
  });

  it("is served as public JSON and linked from the setup surfaces", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });
    const response = await request(app)
      .get("/downloads/socialfanout-chatgpt-action.openapi.json")
      .expect(200)
      .expect("Content-Type", /json/);
    expect(response.body.info.title).toBe("Social Fanout GPT Action");

    for (const page of [
      "public/index.html",
      "public/agents.html",
      "public/docs/quickstart.md",
      "public/faq.html",
    ]) {
      const content = readFileSync(join(process.cwd(), page), "utf8");
      expect(content, page).toContain(
        "/downloads/socialfanout-chatgpt-action.openapi.json",
      );
    }
  });

  it("serves secret-free GPT instructions with the exact operations and approval boundaries", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });
    const response = await request(app)
      .get("/downloads/socialfanout-chatgpt-instructions.txt")
      .expect(200)
      .expect("Content-Type", /text\/plain/);
    const instructions = response.text;
    const schema = actionSchema();

    for (const operation of [
      schema.paths["/v1/publishing/connections"].get,
      schema.paths["/v1/publish"].post,
    ]) {
      expect(instructions).toContain(operation.operationId);
    }
    expect(instructions).toContain("dryRun: true first");
    expect(instructions).toContain("dryRun: false only after that approval");
    expect(instructions).toContain("exact content, media, destination accounts");
    expect(instructions).toContain("specific date, time, and timezone");
    expect(instructions).toContain("Never retry successful targets");
    expect(instructions).toContain("outcome is unknown, do not repeat it");
    expect(instructions).toContain("Do not invent a native URL");
    expect(instructions).toContain("native verification remains pending");
    expect(instructions).not.toMatch(/spk_[a-z0-9_-]+|Bearer\s+\S+/i);

    for (const page of ["public/docs/quickstart.md", "public/docs/agents.md"]) {
      expect(readFileSync(join(process.cwd(), page), "utf8")).toContain(
        "/downloads/socialfanout-chatgpt-instructions.txt",
      );
    }
  });

  it("puts signed-in key setup before connections and preserves the 7-day trial contract", () => {
    const quickstart = readFileSync(
      join(process.cwd(), "public/docs/quickstart.md"),
      "utf8",
    );
    const steps = [
      "## 1. Start your trial and sign in",
      "## 2. Keep your key and connections together",
      "## 3. Connect destinations",
      "## 4. Validate privately, then approve the real post",
    ];
    for (let index = 0; index < steps.length; index += 1) {
      expect(quickstart).toContain(steps[index]);
      if (index > 0) {
        expect(quickstart.indexOf(steps[index])).toBeGreaterThan(
          quickstart.indexOf(steps[index - 1]),
        );
      }
    }
    expect(quickstart).toContain("Publishing setup");
    expect(quickstart).toContain("[Start your 7-day trial](/start)");
    const normalized = quickstart.replace(/\s+/g, " ");
    expect(normalized).toContain("first key is created and selected automatically");
    expect(normalized).toContain(
      "Your first key starts a 7-day trial with full access and no card",
    );
    expect(normalized).toContain("every available publishing destination");
    expect(normalized).toContain("300 destination publishes during the trial");
    expect(normalized).toContain(
      "posting pauses until you pick **Builder ($5.99/month) or Pro ($7.99/month)**",
    );
    expect(normalized).toContain("Your key and connected accounts are kept");
    expect(normalized).not.toMatch(/Free keys?\b|2 platform types|Start for \$0/);
    expect(normalized).toContain("not an ordinary ChatGPT chat");
    expect(normalized).toContain("older npm release (`socialfanout-mcp` version 0.1.1)");
    expect(normalized).not.toContain("socialfanout-mcp@0.1.1");
    expect(normalized).toContain("it does not support `dryRun`");
  });

  it("provides a complete private Claude Desktop configuration on the hosted package without replacing other servers", () => {
    const quickstart = readFileSync(
      join(process.cwd(), "public/docs/quickstart.md"),
      "utf8",
    );
    const mcpSection = quickstart.slice(
      quickstart.indexOf("## 7. Use Claude Desktop"),
      quickstart.indexOf("## Notes"),
    );
    const configs = Array.from(mcpSection.matchAll(/```json\n([\s\S]*?)\n```/g),
      match => JSON.parse(match[1]));
    // The repository is private, so customers get only the hosted package.
    expect(configs).toEqual([
      {
        mcpServers: {
          socialfanout: {
            command: "npx",
            args: [
              "-y",
              "--package=https://socialfanout.com/downloads/socialfanout-mcp-0.1.7.tgz",
              "socialfanout-mcp",
            ],
            env: {
              FANOUT_API_KEY: "your-fanout-api-key",
            },
          },
        },
      },
    ]);
    expect(mcpSection).not.toMatch(/"run",\s*"mcp"|--prefix|source checkout|source runner/);
    const normalized = mcpSection.replace(/\s+/g, " ");
    expect(normalized).toContain("Merge only the `socialfanout` entry");
    expect(normalized).toContain("do not overwrite other servers");
    expect(normalized).toContain("restart Claude Desktop");
    expect(normalized).toContain("older npm release (`socialfanout-mcp` version 0.1.1)");
    expect(normalized).not.toContain("socialfanout-mcp@0.1.1");
    expect(normalized).toContain("it does not support `dryRun`");
  });

  it("discovers only active publish-capable connections with schema-compatible platforms", async () => {
    const store = createMemoryConnectionsStore();
    const registry = createProviderRegistry({
      providers: [
        createBlueskyProvider(),
        createInstagramCommentsProvider({
          appId: "comments-app",
          appSecret: "comments-secret",
          redirectUri:
            "https://socialfanout.com/v1/connections/instagram_comments/callback",
        }),
      ],
    });
    const apiKeyId = fingerprintApiKey("test-key");
    const publishing = await store.create({
      apiKeyId,
      provider: "bluesky",
      handle: "publisher.bsky.social",
      credentials: {
        identifier: "publisher.bsky.social",
        appPassword: "abcd-efgh-ijkl-mnop",
      },
    });
    await store.create({
      apiKeyId,
      provider: "instagram_comments",
      handle: "publisher · Comments",
      credentials: { accessToken: "engagement-only" },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
      connectionsStore: store,
    });

    const response = await request(app)
      .get("/v1/publishing/connections")
      .set("Authorization", "Bearer test-key")
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      connections: [
        {
          id: publishing.id,
          provider: "bluesky",
          handle: "publisher.bsky.social",
          status: "active",
          publishPlatforms: ["bluesky"],
        },
      ],
    });
    expect(JSON.stringify(response.body)).not.toMatch(
      /apiKeyId|credentials|instagram_comments/,
    );
  });
});
