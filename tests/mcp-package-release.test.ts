import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FANOUT_MCP_TOOLS, handleMcpRequest } from "../src/mcp/server.js";
import { PLAN_LIMIT_UPGRADE_URL as API_PLAN_LIMIT_UPGRADE_URL } from "../src/lib/upgrade-links.js";

// The current release is the exact archive the owner publishes to npm. Never
// replace these bytes; cut a new version and update the pin, docs and tests.
// 0.1.5 was built but never published. It predates the plan-limit upgrade link
// in tool errors, so 0.1.6 supersedes it; its archive stays at its public URL.
// 0.1.7 is 0.1.6 plus subject/link/requestKey on fanout_publish_post and the
// three first-comment tools. It was published to npm and the MCP Registry on
// 2026-11-04 and is the install target on every public page.
const CURRENT_RELEASE = "0.1.7";
const CURRENT_RELEASE_SHA256 =
  "64860f9afd359b05619b48bbf4f112d0595baa7d84eb44a82b9cf701f2c4958a";
// npm's dist.integrity for the same bytes. .github/workflows/release-mcp.yml
// (through scripts/verify-mcp-release.mjs) reads CURRENT_RELEASE and both
// hash pins from this file, and refuses to publish unless the archive matches.
const CURRENT_RELEASE_INTEGRITY =
  "sha512-CY2h3aP+eAstDtIcMQ63VSAK2Bk11rNq6+E7fLgQLXDk6GEo3bjAD1hZTkNG0bJdHyW72GnP3pDllKsKgIsc5A==";
const SUPERSEDED_RELEASE = "0.1.5";
// The last published release, kept byte-pinned so its public URL never changes.
const PREVIOUS_RELEASE = "0.1.6";
const PREVIOUS_RELEASE_SHA256 =
  "e61d96d838c78e56a5b704ced8adc6ed7c96e7fae2f3485942517ed71bf123d5";
const NINE_RELEASED_TOOLS = [
  "fanout_health", "fanout_list_providers", "fanout_list_connections",
  "fanout_publishing_capabilities", "fanout_list_posts", "fanout_get_job",
  "fanout_cancel_job", "fanout_start_oauth", "fanout_publish_post",
];
// Listed only while the key has the first-comment capability. The offline
// fetch stub answers no capability request, so packaged discovery hides it.
const CAPABILITY_GATED_TOOL = "fanout_publish_with_first_comment";

const SIX_FILES = [
  "package/LICENSE",
  "package/README.md",
  "package/bin/socialfanout-mcp.mjs",
  "package/dist/fanout-client.js",
  "package/dist/server.js",
  "package/package.json",
].sort();

const READ_TOOLS = [
  "fanout_health",
  "fanout_list_providers",
  "fanout_list_connections",
  "fanout_publishing_capabilities",
  "fanout_list_posts",
  "fanout_get_job",
  "fanout_first_comment_capability",
  "fanout_first_comment_status",
];
const DESTRUCTIVE_TOOLS = ["fanout_publish_post", "fanout_cancel_job"];

// The source repository is private, so a link to it 404s for npm and MCP
// Registry visitors.
const PRIVATE_REPOSITORY = /github\.com[/:]Muse-Nexus\/social-publisher-api/i;
const BANNED_PUBLIC_COPY = [
  /every social network/i,
  /open[- ]?source/i,
  /override only when self-hosting/i,
  /self-host/i,
  // The MCP tool publishes to one destination per call; only the REST
  // targets array fans out in a single request.
  /one call, fan out/i,
];

type PackagedTool = {
  name: string;
  title?: string;
  description: string;
  inputSchema: { properties: Record<string, { type?: unknown }> };
  annotations?: Record<string, unknown>;
};

type ReleaseReading = {
  sha256: string;
  entries: string[];
  files: Record<string, string>;
  serverVersion: string;
  tools: PackagedTool[];
  capabilityReply: { isError?: boolean; content: { text: string }[] };
};

const readings = new Map<string, ReleaseReading>();

function archivePath(version: string): string {
  return join(process.cwd(), `public/downloads/socialfanout-mcp-${version}.tgz`);
}

function sourceJson(path: string) {
  return JSON.parse(readFileSync(join(process.cwd(), "packages/socialfanout-mcp", path), "utf8"));
}

const HOSTED_API = "https://socialfanout.com";
// The Builder link the API returns with Free-plan 402 plan_limit_exceeded
// responses (src/lib/upgrade-links.ts).
const PLAN_LIMIT_UPGRADE_URL = "https://socialfanout.com/signup?plan=builder&ref=g1-402";
const PLAN_LIMIT_MESSAGE = "Free includes 2 platform types per month. Upgrade to publish to tiktok this month.";
const CAPABILITIES = { ok: true, contract: "publishing-capabilities-v1", providerRequestsMade: false, connections: [] };
const CAPABILITIES_CALL = { name: "fanout_publishing_capabilities", arguments: {} };

type JsonRpcReply = { id: unknown; result?: any };

// Extract the real archive into a temporary directory for one reading.
function withExtractedRelease<T>(version: string, read: (root: string, entries: string[]) => T): T {
  const archive = archivePath(version);
  const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim().split("\n").sort();
  const temporary = mkdtempSync(join(tmpdir(), "socialfanout-mcp-release-"));
  try {
    execFileSync("tar", ["-xzf", archive, "-C", temporary]);
    return read(temporary, entries);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

// Speak MCP to the packaged bin with a fetch stub that answers only the one
// expected capabilities GET, so no credentials or provider traffic are used.
function speakToPackagedBin(root: string, env: Record<string, string>, messages: object[], apiBase = HOSTED_API): JsonRpcReply[] {
  return runPackagedBin(root, `const expected = ${JSON.stringify(`${apiBase}/v1/publishing/capabilities`)};
    globalThis.fetch = async (input, init = {}) => {
      if (String(input) !== expected || (init.method ?? "GET") !== "GET" || init.body !== undefined || init.cache !== "no-store" || new Headers(init.headers).get("x-api-key") !== "synthetic-package-fixture") throw new Error("Unexpected packaged request to " + String(input));
      return Response.json(${JSON.stringify(CAPABILITIES)});
    };`, env, messages);
}

// Publish once through the packaged bin against a stubbed API rejection. The
// stub answers only the one expected POST, so nothing leaves the process.
function packagedPublishErrorText(version: string, status: number, body: object): string {
  const [reply] = withExtractedRelease(version, (root) =>
    runPackagedBin(root, `const expected = ${JSON.stringify(`${HOSTED_API}/v1/publish`)};
      globalThis.fetch = async (input, init = {}) => {
        if (String(input) !== expected || init.method !== "POST" || new Headers(init.headers).get("x-api-key") !== "synthetic-package-fixture") throw new Error("Unexpected packaged request to " + String(input));
        return Response.json(${JSON.stringify(body)}, { status: ${status} });
      };`, {}, [{
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "fanout_publish_post", arguments: { accountId: "conn_1", platform: "tiktok", text: "fixture" } },
    }]),
  );
  expect(reply.result.isError).toBe(true);
  expect(reply.result.content).toHaveLength(1);
  return reply.result.content[0].text;
}

function runPackagedBin(root: string, fetchStub: string, env: Record<string, string>, messages: object[]): JsonRpcReply[] {
  const stub = join(root, "offline-fetch.mjs");
  writeFileSync(stub, fetchStub);
  const result = spawnSync(process.execPath, ["--import", stub, join(root, "package/bin/socialfanout-mcp.mjs")], {
    env: { FANOUT_API_KEY: "synthetic-package-fixture", ...env }, encoding: "utf8", timeout: 5000,
    input: messages.map((message) => JSON.stringify(message)).join("\n") + "\n",
  });
  expect(result.error).toBeUndefined(); expect(result.status).toBe(0); expect(result.stderr).toBe("");
  const replies = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(replies).toHaveLength(messages.length);
  return replies;
}

// Read the real archive and prove discovery without credentials or provider
// traffic.
function readRelease(version: string): ReleaseReading {
  const cached = readings.get(version);
  if (cached) return cached;
  return withExtractedRelease(version, (temporary, entries) => {
    const files = Object.fromEntries(
      entries.map((entry) => [entry.replace(/^package\//, ""), readFileSync(join(temporary, entry), "utf8")]),
    );
    const replies = speakToPackagedBin(temporary, {}, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: CAPABILITIES_CALL },
    ]);
    const reading: ReleaseReading = {
      sha256: createHash("sha256").update(readFileSync(archivePath(version))).digest("hex"),
      entries,
      files,
      serverVersion: replies.find((r) => r.id === 1)?.result.serverInfo.version,
      tools: replies.find((r) => r.id === 2)?.result.tools,
      capabilityReply: replies.find((r) => r.id === 3)?.result,
    };
    readings.set(version, reading);
    return reading;
  });
}

describe("versioned MCP release artifacts", () => {
  it.each<[string, number]>([["0.1.4", 9], [SUPERSEDED_RELEASE, 9], [PREVIOUS_RELEASE, 9], [CURRENT_RELEASE, 11]])("ships %s as the six-file archive that answers discovery without provider traffic", (version, toolCount) => {
    const release = readRelease(version);
    expect(release.entries).toEqual(SIX_FILES);
    const packaged = JSON.parse(release.files["package.json"]);
    expect(packaged.version).toBe(version);
    expect(packaged.dependencies ?? {}).toEqual({});
    expect(release.serverVersion).toBe(version);
    expect(release.tools).toHaveLength(toolCount);
    expect(release.tools).toContainEqual(expect.objectContaining({ name: "fanout_publishing_capabilities", inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } }));
    expect(release.tools.find((t) => t.name === "fanout_publish_post")!.inputSchema.properties.dryRun.type).toBe("boolean");
    expect(release.capabilityReply.isError).not.toBe(true);
    expect(JSON.parse(release.capabilityReply.content[0].text)).toEqual(CAPABILITIES);
  });

  it.each([
    ["an empty FANOUT_API_BASE_URL", { FANOUT_API_BASE_URL: "" }, HOSTED_API],
    ["a whitespace-only FANOUT_API_BASE_URL", { FANOUT_API_BASE_URL: "   " }, HOSTED_API],
    ["empty current and legacy overrides", { FANOUT_API_BASE_URL: "", POSTFIZZ_API_BASE_URL: " " }, HOSTED_API],
    ["an empty override beside a legacy override", { FANOUT_API_BASE_URL: "", POSTFIZZ_API_BASE_URL: "https://legacy.example" }, "https://legacy.example"],
    ["a padded explicit override", { FANOUT_API_BASE_URL: " https://override.example ", POSTFIZZ_API_BASE_URL: "https://legacy.example" }, "https://override.example"],
  ])(`sends ${CURRENT_RELEASE} requests to the intended API with %s, never localhost`, (_label, env, apiBase) => {
    const [reply] = withExtractedRelease(CURRENT_RELEASE, (root) =>
      speakToPackagedBin(root, env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: CAPABILITIES_CALL }], apiBase),
    );
    // A wrong base URL surfaces here as the stub's "Unexpected packaged request to <url>" error.
    expect(reply.result.content[0].text).toBe(JSON.stringify(CAPABILITIES, null, 2));
    expect(reply.result.isError).not.toBe(true);
  });

  it(`refuses a REST-style targets array in ${CURRENT_RELEASE} before any request is sent`, () => {
    const [reply] = withExtractedRelease(CURRENT_RELEASE, (root) =>
      speakToPackagedBin(root, {}, [{
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "fanout_publish_post", arguments: { accountId: "conn_1", platform: "bluesky", text: "fixture", dryRun: true, targets: [{ platform: "threads" }] } },
      }]),
    );
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toMatch(/^targets is not supported: fanout_publish_post publishes to one connected destination per call\./);
  });

  it.each([
    ["at the top level", { upgrade_url: PLAN_LIMIT_UPGRADE_URL }],
    ["nested in the error object", { error: { code: "plan_limit_exceeded", message: PLAN_LIMIT_MESSAGE, upgrade_url: PLAN_LIMIT_UPGRADE_URL } }],
  ])(`appends the upgrade link from a 402 plan-limit rejection %s in ${CURRENT_RELEASE} tool errors`, (_label, extra) => {
    const text = packagedPublishErrorText(CURRENT_RELEASE, 402, {
      ok: false,
      error: { code: "plan_limit_exceeded", message: PLAN_LIMIT_MESSAGE },
      ...extra,
      entitlements: { plan: "free", monthlyPublishLimit: 0, platformTypeLimit: 0, engagement: false },
    });
    expect(text).toBe(`${PLAN_LIMIT_MESSAGE} Upgrade: ${PLAN_LIMIT_UPGRADE_URL}`);
    expect(PLAN_LIMIT_UPGRADE_URL).toBe(API_PLAN_LIMIT_UPGRADE_URL);
  });

  it.each<[string, number, object, string]>([
    ["a 402 without an upgrade link (paid plans)", 402, { ok: false, error: { code: "plan_limit_exceeded", message: PLAN_LIMIT_MESSAGE }, entitlements: { plan: "builder" } }, PLAN_LIMIT_MESSAGE],
    ["a 400 validation error", 400, { ok: false, error: { code: "validation_error", message: "text is required." } }, "text is required."],
    ["a 401 invalid key", 401, { ok: false, error: { code: "unauthorized", message: "Invalid API key." } }, "Invalid API key."],
    ["a 500 without a message", 500, { ok: false }, "Social Fanout request failed with status 500"],
  ])(`leaves ${CURRENT_RELEASE} tool errors unchanged for %s`, (_label, status, body, message) => {
    const text = packagedPublishErrorText(CURRENT_RELEASE, status, body);
    expect(text).toBe(message);
    expect(text).not.toContain("Upgrade:");
  });

  it(`shows why ${CURRENT_RELEASE} supersedes the unpublished ${SUPERSEDED_RELEASE}: its tool errors drop the upgrade link`, () => {
    const text = packagedPublishErrorText(SUPERSEDED_RELEASE, 402, {
      ok: false,
      error: { code: "plan_limit_exceeded", message: PLAN_LIMIT_MESSAGE },
      upgrade_url: PLAN_LIMIT_UPGRADE_URL,
    });
    expect(text).toBe(PLAN_LIMIT_MESSAGE);
  });

  it(`gives the ${CURRENT_RELEASE} registry entry a title, website and attributed signup link`, () => {
    const registry = sourceJson("server.json");
    expect(registry.title).toBe("Social Fanout");
    expect(registry.websiteUrl).toBe("https://socialfanout.com/quickstart?ref=g1-registry");
    const [npmPackage] = registry.packages;
    const apiKey = npmPackage.environmentVariables.find((variable: { name: string }) => variable.name === "FANOUT_API_KEY");
    expect(apiKey).toMatchObject({ isRequired: true, isSecret: true });
    expect(apiKey.description).toContain("https://socialfanout.com/signup?ref=g1-registry");
    // Every socialfanout.com link in the registry entry carries the registry ref.
    const links = JSON.stringify(registry).match(/https:\/\/socialfanout\.com\/[^\s"]+/g) ?? [];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(link).toMatch(/\?ref=g1-registry$/);
  });

  it(`keeps the ${CURRENT_RELEASE} bytes, package metadata and released tool definitions unchanged`, async () => {
    const release = readRelease(CURRENT_RELEASE);
    expect(release.sha256).toBe(CURRENT_RELEASE_SHA256);
    expect(`sha512-${createHash("sha512").update(readFileSync(archivePath(CURRENT_RELEASE))).digest("base64")}`).toBe(
      CURRENT_RELEASE_INTEGRITY,
    );
    const source = sourceJson("package.json");
    const registry = sourceJson("server.json");
    expect(JSON.parse(release.files["package.json"])).toEqual(source);
    expect(release.files["README.md"]).toBe(readFileSync(join(process.cwd(), "packages/socialfanout-mcp/README.md"), "utf8"));
    expect(release.files["bin/socialfanout-mcp.mjs"]).toBe(readFileSync(join(process.cwd(), "packages/socialfanout-mcp/bin/socialfanout-mcp.mjs"), "utf8"));
    expect(source.version).toBe(CURRENT_RELEASE);
    expect(registry.version).toBe(CURRENT_RELEASE);
    expect(registry.packages).toEqual([expect.objectContaining({ registryType: "npm", identifier: source.name, version: CURRENT_RELEASE })]);
    expect(registry.name).toBe(source.mcpName);
    // The 2025-12-11 server.json schema caps description at 100 characters;
    // mcp-publisher rejects anything longer.
    expect(registry.description.length).toBeLessThanOrEqual(100);
    // The archive's tools are exactly the source tools, with only the
    // capability-gated write tool hidden by offline discovery.
    expect(FANOUT_MCP_TOOLS.map(tool => tool.name)).toEqual([
      "fanout_first_comment_capability", "fanout_first_comment_status", CAPABILITY_GATED_TOOL,
      ...NINE_RELEASED_TOOLS,
    ]);
    expect(release.tools).toEqual(JSON.parse(JSON.stringify(
      FANOUT_MCP_TOOLS.filter(tool => tool.name !== CAPABILITY_GATED_TOOL),
    )));
    const publish = release.tools.find(tool => tool.name === "fanout_publish_post")!;
    expect(publish.inputSchema.properties.requestKey).toEqual({
      type: "string", minLength: 1, maxLength: 200,
      pattern: "^(?!strict-v1:)[\\x21-\\x7e]+$", description: expect.any(String),
    });
    expect(publish.inputSchema.properties.subject).toEqual({ type: "string", description: expect.any(String) });
    expect(publish.inputSchema.properties.link).toEqual({ type: "string", description: expect.any(String) });
    const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, {} as never);
    expect(init?.result).toMatchObject({ serverInfo: { version: CURRENT_RELEASE } });
  });

  it(`keeps the published ${PREVIOUS_RELEASE} bytes and its nine tools without the ${CURRENT_RELEASE} additions`, () => {
    const release = readRelease(PREVIOUS_RELEASE);
    expect(release.sha256).toBe(PREVIOUS_RELEASE_SHA256);
    expect(release.serverVersion).toBe(PREVIOUS_RELEASE);
    expect(release.tools.map(tool => tool.name)).toEqual(NINE_RELEASED_TOOLS);
    const publish = release.tools.find(tool => tool.name === "fanout_publish_post")!;
    for (const field of ["requestKey", "subject", "link"]) expect(publish.inputSchema.properties).not.toHaveProperty(field);
  });

  it(`sends a ${CURRENT_RELEASE} requestKey only as Idempotency-Key, with subject and link in the body`, () => {
    const [reply] = withExtractedRelease(CURRENT_RELEASE, (root) =>
      runPackagedBin(root, `const expected = ${JSON.stringify(`${HOSTED_API}/v1/publish`)};
        globalThis.fetch = async (input, init = {}) => {
          const headers = new Headers(init.headers);
          if (String(input) !== expected || init.method !== "POST" || headers.get("x-api-key") !== "synthetic-package-fixture") throw new Error("Unexpected packaged request to " + String(input));
          const body = JSON.parse(init.body);
          if (headers.get("idempotency-key") !== "rc-key-1" || "requestKey" in body || "idempotencyKey" in body || body.subject !== "Pin title" || body.link !== "https://example.com/pin" || body.dryRun !== true) throw new Error("Unexpected packaged publish body");
          return Response.json({ ok: true, dryRun: true });
        };`, {}, [{
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "fanout_publish_post", arguments: { accountId: "conn_1", platform: "pinterest", text: "fixture", subject: "Pin title", link: " https://example.com/pin ", dryRun: true, requestKey: "rc-key-1" } },
      }]),
    );
    expect(reply.result.isError).not.toBe(true);
    expect(JSON.parse(reply.result.content[0].text)).toEqual({ ok: true, dryRun: true });
  });

  it(`drops the private repository and uses public npm links in ${CURRENT_RELEASE}`, () => {
    const release = readRelease(CURRENT_RELEASE);
    const packaged = JSON.parse(release.files["package.json"]);
    const registry = sourceJson("server.json");
    expect(packaged).not.toHaveProperty("repository");
    expect(registry).not.toHaveProperty("repository");
    expect(packaged.homepage).toBe("https://socialfanout.com/quickstart?ref=g1-npm");
    expect(packaged.bugs).toEqual({ url: "https://socialfanout.com" });
    expect(packaged.license).toBe("MIT");
    for (const [path, text] of Object.entries({ ...release.files, "server.json": JSON.stringify(registry) })) {
      expect(`${path}: ${PRIVATE_REPOSITORY.test(text) ? "private repository link" : "ok"}`).toBe(`${path}: ok`);
    }
    expect(release.files["README.md"]).toContain("https://socialfanout.com/signup?ref=g1-npm");
  });

  it(`annotates every ${CURRENT_RELEASE} tool so clients can ask before destructive calls`, () => {
    const { tools } = readRelease(CURRENT_RELEASE);
    expect(tools.map((tool) => tool.name).sort()).toEqual([...READ_TOOLS, ...DESTRUCTIVE_TOOLS, "fanout_start_oauth"].sort());
    for (const tool of tools) {
      expect(tool.title, tool.name).toMatch(/\S/);
      expect(tool.annotations, tool.name).toMatchObject({ title: tool.title });
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint, tool.name).toBe("boolean");
    }
    for (const name of READ_TOOLS) {
      expect(tools.find((tool) => tool.name === name)?.annotations, name).toMatchObject({ readOnlyHint: true });
    }
    for (const name of DESTRUCTIVE_TOOLS) {
      expect(tools.find((tool) => tool.name === name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    expect(tools.find((tool) => tool.name === "fanout_start_oauth")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    const publish = tools.find((tool) => tool.name === "fanout_publish_post")!;
    expect(publish.annotations).toMatchObject({ idempotentHint: false, openWorldHint: true });
    expect(publish.description).toMatch(/dryRun=true first.*only after the user approves the exact content, destination and schedule/);
  });

  it(`keeps banned claims out of every ${CURRENT_RELEASE} public surface`, () => {
    const release = readRelease(CURRENT_RELEASE);
    const surfaces = {
      ...release.files,
      "server.json": readFileSync(join(process.cwd(), "packages/socialfanout-mcp/server.json"), "utf8"),
      "tools/list": JSON.stringify(release.tools),
    };
    for (const [path, text] of Object.entries(surfaces)) {
      for (const banned of BANNED_PUBLIC_COPY) {
        expect(`${path}: ${banned.test(text) ? banned : "ok"}`).toBe(`${path}: ok`);
      }
    }
  });
});
