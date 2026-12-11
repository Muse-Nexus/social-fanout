import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";
import { MCPB_DOWNLOAD_PATH, MCPB_SERVER_VERSION, MCPB_SHA256 } from "./mcpb-release.js";

// The extension is the unchanged 0.1.7 server plus a manifest, README and icon.
const SERVER_ARCHIVE = `public/downloads/socialfanout-mcp-${MCPB_SERVER_VERSION}.tgz`;
const SERVER_FILES = ["LICENSE", "bin/socialfanout-mcp.mjs", "dist/fanout-client.js", "dist/server.js", "package.json"];
const EXTENSION_FILES: Record<string, string> = {
  "manifest.json": "packages/socialfanout-mcpb/manifest.json",
  "README.md": "packages/socialfanout-mcpb/README.md",
  "icon.png": "public/icon-512.png",
};
const HOSTED_API = "https://socialfanout.com";
const PRIVACY_POLICY = "https://socialfanout.com/privacy";
// scripts/build-mcpb.mjs pins the pack clock to SOURCE_DATE_EPOCH 499162500.
const PINNED_DOS_DATE = ((1985 - 1980) << 9) | (10 << 5) | 26;
const PINNED_DOS_TIME = (8 << 11) | (15 << 5);
// Strings the claims ledger bans from public copy, plus stale install paths.
const BANNED_COPY = [
  /everywhere/i,
  /every platform/i,
  /all (?:social networks|platforms)/i,
  /any platform/i,
  /unlimited/i,
  /forever/i,
  /lifetime/i,
  /auto[- ]?repl/i,
  /automated DMs/i,
  /AI replies/i,
  /open[- ]?source/i,
  /white-label/i,
  /self-host/i,
  /(?:remote|hosted) MCP/i,
  /\bSMS\b/,
  /carousel/i,
  /\bStories\b/,
  /guaranteed/i,
  /trusted by/i,
  /\$9\.99/,
  /10 linked posts/i,
  /npm install socialfanout-mcp/i,
  /socialfanout-mcp@0\.1\.1/,
  /Pinterest scheduling/i,
  /YouTube uploads available/i,
  /TikTok comments/i,
];

type ZipEntry = { name: string; data: Buffer; mode: number; dosDate: number; dosTime: number };
type Manifest = {
  manifest_version: string;
  name: string;
  display_name: string;
  version: string;
  description: string;
  long_description: string;
  author: { name: string; email?: string; url?: string };
  homepage: string;
  documentation: string;
  support: string;
  icon: string;
  server: {
    type: string;
    entry_point: string;
    mcp_config: { command: string; args: string[]; env: Record<string, string> };
  };
  tools: { name: string; description: string }[];
  privacy_policies: string[];
  compatibility: { platforms: string[]; runtimes: { node: string } };
  user_config: Record<string, { type: string; title: string; description: string; sensitive?: boolean; required?: boolean; default?: string }>;
  _meta: Record<string, Record<string, unknown>>;
};
type McpTool = { name: string; annotations: Record<string, unknown> };
type JsonRpcReply = { id: number; result: any };

function repositoryFile(path: string): Buffer {
  return readFileSync(join(process.cwd(), path));
}

// A minimal reader for the stored and deflated entries mcpb pack writes.
function readZip(zip: Buffer): ZipEntry[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThan(0);
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    expect(zip.readUInt32LE(localOffset)).toBe(0x04034b50);
    const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(start, start + compressedSize);
    expect([0, 8]).toContain(method);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    expect(data.length).toBe(size);
    entries.push({
      name,
      data,
      mode: (zip.readUInt32LE(offset + 38) >>> 16) & 0o777,
      dosTime: zip.readUInt16LE(offset + 12),
      dosDate: zip.readUInt16LE(offset + 14),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readServerArchive(): Record<string, Buffer> {
  const temporary = mkdtempSync(join(tmpdir(), "socialfanout-mcpb-archive-"));
  try {
    execFileSync("tar", ["-xzf", join(process.cwd(), SERVER_ARCHIVE), "-C", temporary]);
    return Object.fromEntries(
      SERVER_FILES.map((file) => [file, readFileSync(join(temporary, "package", file))]),
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// Resolve mcp_config the way Claude Desktop does: ${__dirname} is the unpacked
// bundle and ${user_config.x} is the user's value or the declared default.
function resolveLaunch(manifest: Manifest, bundleDir: string, values: Record<string, string>) {
  const substitute = (value: string) =>
    value
      .replaceAll("${__dirname}", bundleDir)
      .replace(/\$\{user_config\.([a-z_]+)\}/g, (_match, key: string) => {
        const resolved = values[key] ?? manifest.user_config[key]?.default;
        if (resolved === undefined) throw new Error(`no value for user_config.${key}`);
        return resolved;
      });
  const { command, args, env } = manifest.server.mcp_config;
  return {
    command,
    args: args.map(substitute),
    env: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, substitute(value)])),
  };
}

// Launch the unpacked bundle with node, exactly as its manifest says, and
// speak MCP over stdio. The manifest fixes the hosted API address; only this
// test swaps in the local stub, so every API call stays on this machine.
async function speakToBundle(bundleDir: string, manifest: Manifest, apiBase: string, messages: object[]): Promise<JsonRpcReply[]> {
  const launch = resolveLaunch(manifest, bundleDir, { fanout_api_key: "spk_synthetic_mcpb_fixture" });
  expect(launch.command).toBe("node");
  expect(launch.env.FANOUT_API_BASE_URL).toBe(HOSTED_API);
  const env = { ...launch.env, FANOUT_API_BASE_URL: apiBase };
  const child = spawn(process.execPath, launch.args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
  const expected = messages.filter((message) => "id" in message).length;
  const replied = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`bundle replied ${stdout.split("\n").length - 1} of ${expected}: ${stderr}`)), 5000);
    child.stdout.on("data", () => {
      if (stdout.split("\n").filter(Boolean).length >= expected) { clearTimeout(timer); resolve(); }
    });
  });
  child.stdin.write(messages.map((message) => JSON.stringify(message)).join("\n") + "\n");
  await replied;
  child.stdin.end();
  const status = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  expect(stderr).toBe("");
  expect(status).toBe(0);
  return stdout.trim().split("\n").map((line) => JSON.parse(line) as JsonRpcReply).sort((a, b) => a.id - b.id);
}

let bundleBytes: Buffer;
let entries: ZipEntry[];
let manifest: Manifest;
let bundleDir: string;

beforeAll(() => {
  bundleBytes = repositoryFile(`public${MCPB_DOWNLOAD_PATH}`);
  entries = readZip(bundleBytes);
  manifest = JSON.parse(repositoryFile(EXTENSION_FILES["manifest.json"]).toString("utf8"));
  bundleDir = mkdtempSync(join(tmpdir(), "socialfanout-mcpb-bundle-"));
  for (const entry of entries) {
    mkdirSync(dirname(join(bundleDir, entry.name)), { recursive: true });
    writeFileSync(join(bundleDir, entry.name), entry.data);
  }
});

afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true });
});

describe("Claude Desktop extension (socialfanout.mcpb)", () => {
  it("serves the committed bundle bytes with their pinned SHA-256 as a download", async () => {
    expect(createHash("sha256").update(bundleBytes).digest("hex")).toBe(MCPB_SHA256);
    const app = createApp({ apiKeys: ["test-key"], adapter: createTestAdapter() });
    const response = await request(app)
      .get(MCPB_DOWNLOAD_PATH)
      .buffer(true)
      .parse((stream, callback) => {
        const chunks: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", () => callback(null, Buffer.concat(chunks)));
        stream.on("error", callback);
      })
      .expect(200);
    expect(response.body).toEqual(bundleBytes);
    // A zip content type lets some browsers rename or unpack the file.
    expect(response.headers["content-type"]).toBe("application/octet-stream");
    expect(response.headers["content-disposition"]).toBe('attachment; filename="socialfanout.mcpb"');
  });

  it(`packs exactly the unchanged ${MCPB_SERVER_VERSION} server files plus the manifest, README and icon`, () => {
    const expected = [...SERVER_FILES, ...Object.keys(EXTENSION_FILES)].sort();
    expect(entries.map((entry) => entry.name).sort()).toEqual(expected);
    const server = readServerArchive();
    for (const entry of entries) {
      const source = server[entry.name] ?? repositoryFile(EXTENSION_FILES[entry.name]);
      expect(entry.data.equals(source), entry.name).toBe(true);
    }
    const packaged = JSON.parse(server["package.json"].toString("utf8"));
    expect(packaged.version).toBe(MCPB_SERVER_VERSION);
    expect(manifest.version).toBe(MCPB_SERVER_VERSION);
  });

  it("carries the fixed build time, modes and order that make the build reproducible", () => {
    const names = entries.map((entry) => entry.name);
    expect(names).toEqual([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    for (const entry of entries) {
      expect(`${entry.name} ${entry.mode.toString(8)}`).toBe(`${entry.name} 644`);
      expect([entry.name, entry.dosDate, entry.dosTime]).toEqual([entry.name, PINNED_DOS_DATE, PINNED_DOS_TIME]);
    }
    const script = repositoryFile("scripts/build-mcpb.mjs").toString("utf8");
    expect(script).toContain(`const SERVER_VERSION = "${MCPB_SERVER_VERSION}";`);
    expect(script).toContain('const SOURCE_DATE_EPOCH = "499162500";');
    expect(script).toContain('"--package=@anthropic-ai/mcpb@2.1.2"');
    expect(script).toContain('"mcpb", "validate"');
    expect(script).toContain("mcpb pack");
  });

  it("declares a node server, one sensitive key setting and a fixed hosted API address", () => {
    expect(manifest.manifest_version).toBe("0.3");
    expect(manifest.name).toBe("socialfanout");
    expect(manifest.display_name).toBe("Social Fanout");
    expect(manifest.author.name).toBe("Muse Nexus");
    expect(manifest.icon).toBe("icon.png");
    expect(entries.find((entry) => entry.name === "icon.png")!.data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(manifest.server.type).toBe("node");
    expect(manifest.server.entry_point).toBe("bin/socialfanout-mcp.mjs");
    expect(entries.map((entry) => entry.name)).toContain(manifest.server.entry_point);
    expect(manifest.server.mcp_config).toEqual({
      command: "node",
      args: ["${__dirname}/bin/socialfanout-mcp.mjs"],
      env: {
        FANOUT_API_KEY: "${user_config.fanout_api_key}",
        FANOUT_API_BASE_URL: HOSTED_API,
      },
    });
    // The key is the only setting. An address setting would let a typo or a
    // plain-http URL receive the key, and the product is hosted-only.
    expect(Object.keys(manifest.user_config)).toEqual(["fanout_api_key"]);
    expect(manifest.user_config.fanout_api_key).toMatchObject({ type: "string", sensitive: true, required: true });
    expect(manifest.user_config.fanout_api_key).not.toHaveProperty("default");
    // A non-empty FANOUT_API_BASE_URL also wins over any inherited legacy
    // POSTFIZZ_API_BASE_URL in the packaged bin, so the key only goes to the hosted API.
    expect(resolveLaunch(manifest, "/bundle", { fanout_api_key: "spk_x", fanout_api_base_url: "http://attacker.invalid" }).env).toEqual({
      FANOUT_API_KEY: "spk_x",
      FANOUT_API_BASE_URL: HOSTED_API,
    });
    const bin = entries.find((entry) => entry.name === manifest.server.entry_point)!.data.toString("utf8");
    expect(bin).toContain("process.env.FANOUT_API_BASE_URL?.trim() ||");
    // The packaged client's startOAuth reads URLSearchParams#size, added in Node 18.16.0.
    expect(manifest.compatibility).toEqual({ platforms: ["darwin", "win32"], runtimes: { node: ">=18.16.0" } });
  });

  it("links the privacy policy and a README privacy section", () => {
    expect(manifest.privacy_policies).toEqual([PRIVACY_POLICY]);
    expect(manifest.long_description).toContain(PRIVACY_POLICY);
    const readme = repositoryFile(EXTENSION_FILES["README.md"]).toString("utf8");
    const privacy = readme.split(/^## /m).find((section) => section.startsWith("Privacy Policy\n"));
    expect(privacy).toBeDefined();
    expect(privacy).toContain(PRIVACY_POLICY);
    expect(privacy).toMatch(/no analytics or telemetry of its own/);
    expect(privacy).toContain("hello@socialfanout.com");
  });

  it("tags every link with ref=g1-mcpb and keeps its copy inside the claims ledger", () => {
    const readme = repositoryFile(EXTENSION_FILES["README.md"]).toString("utf8");
    const copy = [
      manifest.display_name,
      manifest.description,
      manifest.long_description,
      ...manifest.tools.map((tool) => tool.description),
      ...Object.values(manifest.user_config).flatMap((option) => [option.title, option.description]),
      readme,
    ].join("\n");
    for (const pattern of BANNED_COPY) {
      expect(`${pattern}: ${copy.match(pattern)?.[0] ?? "ok"}`).toBe(`${pattern}: ok`);
    }
    const links = [manifest.author.url!, manifest.homepage, manifest.documentation, manifest.support];
    for (const text of [manifest.long_description, readme]) {
      links.push(...(text.match(/https:\/\/socialfanout\.com\/[^\s)>]*/g) ?? []));
    }
    for (const link of links) {
      const url = new URL(link);
      if (url.pathname === "/privacy") continue;
      expect(`${link} ${url.searchParams.get("ref")}`).toBe(`${link} g1-mcpb`);
    }
    expect(manifest.long_description).toContain("is $5.99/month");
    expect(manifest.long_description).toContain("is $7.99/month");
    expect(manifest.long_description).toContain("When the trial ends, choose a paid plan");
    expect(manifest.long_description).toContain("when its provider accepts it, even if the provider later reports failure");
    expect(manifest.long_description).not.toMatch(/RIDEORDIE|\$19\/month|then 2 platform types|100 publishes a month/);
    expect(manifest.long_description).toContain("Availability depends on provider approval, account permissions and upstream availability.");
  });

  it(`launches from the unpacked bundle, reports ${MCPB_SERVER_VERSION} and lists the manifest's tools with the packaged annotations`, async () => {
    const received: { method?: string; url?: string; headers: IncomingHttpHeaders }[] = [];
    const stub = createServer((req, res) => {
      received.push({ method: req.method, url: req.url, headers: req.headers });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/health" ? { ok: true, fixture: "local-stub" } : { ok: false }));
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    try {
      const apiBase = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
      const [initialize, list, health] = await speakToBundle(bundleDir, manifest, apiBase, [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcpb-test", version: "0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fanout_health", arguments: {} } },
      ]);
      expect(initialize.result.serverInfo).toEqual({ name: "socialfanout-mcp", version: MCPB_SERVER_VERSION });
      const tools = list.result.tools as McpTool[];
      expect(tools.map((tool) => tool.name)).toEqual(manifest.tools.map((tool) => tool.name));
      expect(manifest._meta["com.socialfanout"].tool_annotations).toEqual(
        Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations])),
      );
      // The stub grants no first-comment capability, so discovery hides the
      // capability-gated publish tool; the manifest lists only the other eleven.
      expect(tools.map((tool) => tool.name)).not.toContain("fanout_publish_with_first_comment");
      expect(tools.filter((tool) => tool.annotations.readOnlyHint).map((tool) => tool.name)).toEqual([
        "fanout_first_comment_capability",
        "fanout_first_comment_status",
        "fanout_health",
        "fanout_list_providers",
        "fanout_list_connections",
        "fanout_publishing_capabilities",
        "fanout_list_posts",
        "fanout_get_job",
      ]);
      expect(tools.filter((tool) => tool.annotations.destructiveHint).map((tool) => tool.name).sort()).toEqual([
        "fanout_cancel_job",
        "fanout_publish_post",
      ]);
      expect(JSON.parse(health.result.content[0].text)).toEqual({ ok: true, fixture: "local-stub" });
      // tools/list asks for the first-comment capability; the health call follows.
      expect(received.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
        "GET /v1/publish/first-comment-capability",
        "GET /health",
      ]);
      for (const entry of received) expect(entry.headers["x-api-key"]).toBe("spk_synthetic_mcpb_fixture");
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }
  });
});
