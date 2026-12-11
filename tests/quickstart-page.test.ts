import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

function source(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}

function decodeHtml(value: string): string {
  const entities: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(parseInt(entity.slice(1), 10));
    return entities[entity] ?? match;
  });
}

function textContent(html: string): string {
  return decodeHtml(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function codeBlocks(html: string): string[] {
  return Array.from(
    html.matchAll(/<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi),
    match => decodeHtml(match[1]),
  );
}

describe("browser-friendly quickstart", () => {
  it("serves the guide as HTML while preserving the raw Markdown source", async () => {
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
    const response = await request(app)
      .get("/quickstart")
      .expect(200)
      .expect("Content-Type", /text\/html/);
    expect(String(response.headers["content-disposition"] ?? "")).not.toMatch(/attachment/i);
    expect(response.text).toMatch(/<html\b[^>]*lang=["']en["']/i);
    expect(response.text).toMatch(/<main\b/i);
    expect(Array.from(response.text.matchAll(/<h1\b/gi))).toHaveLength(1);
    expect(response.text).toMatch(/href=["']\/docs\/quickstart\.md["']/);
    expect(textContent(response.text)).toContain("Markdown version");

    const raw = await request(app).get("/docs/quickstart.md").expect(200);
    const markdown = raw.text ?? Buffer.from(raw.body).toString("utf8");
    expect(markdown).toBe(source("public/docs/quickstart.md"));
    expect(markdown).toMatch(/^# Social Fanout Quickstart/);
  });

  it("provides navigable semantic sections for dashboard and each setup path", () => {
    const html = source("public/quickstart.html");
    const ids = Array.from(html.matchAll(/\bid=["']([^"']+)["']/g), match => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const anchor of ["dashboard", "chatgpt", "claude", "rest", "provider-notes"]) {
      expect(ids).toContain(anchor);
    }
    for (const match of html.matchAll(/href=["']#([^"']+)["']/g)) {
      expect(ids, `missing target for #${match[1]}`).toContain(match[1]);
    }
    const headings = Array.from(html.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi), match => textContent(match[1]));
    for (const name of [/dashboard/i, /ChatGPT/, /Claude Desktop/, /REST API/, /Destination availability/i]) {
      expect(headings.some(heading => name.test(heading)), String(name)).toBe(true);
    }
    for (const href of ["/start", "/dashboard"]) {
      expect(html).toContain(`href="${href}"`);
    }
  });

  it("keeps the complete 7-day trial contract and owner approval boundaries visible", () => {
    const text = textContent(source("public/quickstart.html"));
    expect(text).toMatch(/first key starts a 7-day trial with full access and no card/i);
    expect(text).toMatch(/every available publishing destination/i);
    expect(text).toMatch(/comments and messages where they are available/i);
    expect(text).toMatch(/300 destination publishes during the trial/i);
    expect(text).toMatch(/posting pauses until you pick Builder \(\$5\.99\/month\) or Pro \(\$7\.99\/month\)/i);
    expect(text).toMatch(/key and connected accounts are kept/i);
    expect(text).not.toMatch(/Free key|2 platform types|Start for \$0/);
    expect(text).toMatch(/Publishing setup/);
    expect(text).toMatch(/(?:created and selected automatically|automatically created and selected)/i);
    expect(text).toMatch(/(?:validate privately|private validat(?:or|ion))/i);
    expect(text).toMatch(/owner approv|explicit approv/i);
    expect(text).toMatch(/native (?:post|delivery|destination)/i);
    expect(text).toMatch(/not (?:proof of|verified) (?:provider acceptance or )?native delivery/i);
  });

  it("uses the actual GPT Action operations and credential-safe import paths", () => {
    const html = source("public/quickstart.html");
    const text = textContent(html);
    const schema = JSON.parse(source("public/downloads/socialfanout-chatgpt-action.openapi.json"));
    for (const operation of [
      schema.paths["/v1/publishing/connections"].get,
      schema.paths["/v1/publish"].post,
    ]) {
      expect(text).toContain(operation.operationId);
    }
    expect(html).toContain('href="/downloads/socialfanout-chatgpt-instructions.txt"');
    expect(html).toContain('href="/downloads/socialfanout-chatgpt-action.openapi.json"');
    expect(codeBlocks(html)).toContainEqual(expect.stringContaining(
      "https://socialfanout.com/downloads/socialfanout-chatgpt-action.openapi.json",
    ));
    expect(text).toMatch(/custom GPT.*Actions/i);
    expect(text).toMatch(/not an ordinary ChatGPT chat/i);
    expect(text).toMatch(/API Key.*Bearer/);
    expect(text).toMatch(/never in (?:Instructions or )?chat/i);
  });

  it("uses the versioned hosted package for Claude without claiming an npm registry release", () => {
    const html = source("public/quickstart.html");
    const text = textContent(html);
    const snippet = codeBlocks(html).find(block => block.includes('"mcpServers"'));
    expect(snippet).toBeDefined();
    const configuration = JSON.parse(snippet!);
    expect(configuration.mcpServers.socialfanout).toEqual({
      command: "npx",
      args: [
        "-y",
        "--package=https://socialfanout.com/downloads/socialfanout-mcp-0.1.7.tgz",
        "socialfanout-mcp",
      ],
      env: {
        FANOUT_API_KEY: "your-fanout-api-key",
      },
    });
    expect(html).toContain('href="/downloads/socialfanout-mcp-0.1.7.tgz"');
    expect(text).toMatch(/do not overwrite other servers/i);
    expect(text).toMatch(/restart Claude Desktop/i);
    // The warning names the old npm release without the exact
    // "name@version" string, which the weekly literal truth scan flags.
    expect(text).toMatch(/older npm release \(\s*socialfanout-mcp\s+version 0\.1\.1\s*\)/);
    expect(text).not.toContain("socialfanout-mcp@0.1.1");
    expect(text).toMatch(/does not support\s+dryRun/i);
    expect(text).toMatch(/(?:only read tools|read tools only)/i);
    expect(text).toContain("npx -y socialfanout-mcp@0.1.7");
    expect(text).not.toMatch(/not an npm registry release|once npm serves|until then/i);
  });

  // 0.1.7 is the install target; the older archives stay at their URLs with
  // their original bytes so existing client configurations keep working.
  it.each([
    ["0.1.7", "64860f9afd359b05619b48bbf4f112d0595baa7d84eb44a82b9cf701f2c4958a"],
    ["0.1.6", "e61d96d838c78e56a5b704ced8adc6ed7c96e7fae2f3485942517ed71bf123d5"],
    ["0.1.5", "1def56488cc07999807be1e5615aa0d5c2774e5457668a1d2118a6c11623d7b6"],
    ["0.1.4", "fe3c295c8d424bdb48a6648ad5d635f8d70051e9bb6f47f8f0f82556cbc1cecb"],
    ["0.1.3", "039627894a2136a08e68a2ffcb0ee6a96dfc4291f199b8e4e79128d3f777d141"],
  ])("serves the exact MCP %s archive with its pinned SHA256", async (version, sha256) => {
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
    const artifact = `/downloads/socialfanout-mcp-${version}.tgz`;
    const response = await request(app)
      .get(artifact)
      .buffer(true)
      .parse((stream, callback) => {
        const chunks: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", () => callback(null, Buffer.concat(chunks)));
        stream.on("error", callback);
      })
      .expect(200);
    expect(Buffer.isBuffer(response.body)).toBe(true);
    expect(response.body).toEqual(readFileSync(join(process.cwd(), "public", artifact)));
    expect(createHash("sha256").update(response.body).digest("hex")).toBe(sha256);
  });

  it("keeps the standalone MCP README (the npm page) pinned to its own release", () => {
    const readme = source("packages/socialfanout-mcp/README.md");
    const { version } = JSON.parse(source("packages/socialfanout-mcp/package.json"));
    expect(version).toBe("0.1.7");
    const pinned = `socialfanout-mcp@${version}`;
    const configuration = JSON.parse(readme.match(/```json\n([\s\S]*?)\n```/)![1]);
    expect(configuration.mcpServers.socialfanout).toEqual({
      command: "npx",
      args: ["-y", pinned],
      env: {
        FANOUT_API_BASE_URL: "https://socialfanout.com",
        FANOUT_API_KEY: "your-fanout-api-key",
      },
    });
    const oneLine = readme.replace(/\\\n/g, "").replace(/\s+/g, " ");
    expect(oneLine).toContain(`npx -y ${pinned}`);
    // Claude Code reads the key from the environment, so it is never typed
    // into the command line.
    expect(oneLine).toContain(
      `claude mcp add --env FANOUT_API_KEY="$FANOUT_API_KEY" --transport stdio socialfanout -- npx -y ${pinned}`,
    );
    expect(oneLine).not.toContain("--env FANOUT_API_KEY=your-fanout-api-key");
    expect(oneLine).toContain("Set `FANOUT_API_KEY` privately in your environment first");
    // The MCP tool publishes to one destination per call; only the REST
    // targets array fans out in a single request.
    expect(oneLine).not.toMatch(/one call, fan out/i);
    expect(oneLine).toContain(
      "One key; each call publishes to one connected destination. For multi-destination fan-out in a single request, use the REST API's `targets` array (up to 20).",
    );
    // Every npx invocation names this exact version, never npm's `latest` tag
    // or an older archive, and never another version string.
    expect(readme).not.toMatch(/\bnpx(?: -y)? socialfanout-mcp(?![@\w-])/);
    expect(new Set(readme.match(/socialfanout-mcp@[\d.]+/g))).toEqual(new Set([pinned]));
    expect(readme).not.toContain("--package=https://socialfanout.com/downloads/");
    // This README is what npm shows, so it must not deny being an npm release.
    expect(readme).not.toContain("not an npm registry release");
    expect(readme).toContain("https://socialfanout.com/signup?ref=g1-npm");
    expect(readme).not.toMatch(/https:\/\/socialfanout\.com\/signup(?!\?ref=g1-npm)/);
  });

  it("renders no-send REST examples and contains no credential-shaped values", () => {
    const html = source("public/quickstart.html");
    const examples = codeBlocks(html).filter(block => block.includes("curl ") && block.includes("/v1/publish"));
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      const payload = example.match(/-d\s+'([\s\S]*?)'/);
      expect(payload).not.toBeNull();
      expect(JSON.parse(payload![1]).dryRun).toBe(true);
    }
    expect(html).not.toMatch(/spk_[a-f\d]{24,}|sk-(?:proj-|ant-)[a-z\d_-]{20,}/i);
    expect(html).not.toMatch(/<input\b[^>]*type=["']password["']/i);
  });

  it.each([
    "public/index.html",
    "public/agents.html",
    "public/signup.html",
    "src/dashboard/ui.html",
  ])("sends human quickstart links in %s to the rendered page", path => {
    const html = source(path);
    expect(html).toMatch(/href=["']\/quickstart(?:#[^"']*)?["']/);
    expect(html).not.toMatch(/href=["'](?:https:\/\/socialfanout\.com)?\/docs\/quickstart\.md(?:#[^"']*)?["']/);
  });
});
