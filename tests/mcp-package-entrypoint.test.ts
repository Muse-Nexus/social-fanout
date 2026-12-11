import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const packageRoot = new URL("../packages/socialfanout-mcp/", import.meta.url);
let fixtureRoot: string;

beforeAll(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), "socialfanout-mcp-entrypoint-"));
  await mkdir(join(fixtureRoot, "bin"));
  await mkdir(join(fixtureRoot, "dist"));
  await copyFile(
    new URL("bin/socialfanout-mcp.mjs", packageRoot),
    join(fixtureRoot, "bin/socialfanout-mcp.mjs"),
  );
  await writeFile(join(fixtureRoot, "package.json"), '{"type":"module"}');
  // Test the actual entrypoint before CI builds dist, without loading any
  // credentials or calling a real API. The fixture only reports routing.
  await writeFile(
    join(fixtureRoot, "dist/server.js"),
    `export function runStdioServer() {
      process.stdout.write(JSON.stringify({
        baseUrl: process.env.FANOUT_API_BASE_URL ?? process.env.POSTFIZZ_API_BASE_URL ?? "http://localhost:3000"
      }));
    }`,
  );
  await writeFile(
    join(fixtureRoot, "fetch-stub.mjs"),
    `globalThis.fetch = async url => new Response(JSON.stringify({ url: String(url) }), {
      headers: { "content-type": "application/json" }
    });`,
  );
});

afterAll(async () => {
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
});

describe("standalone MCP package entrypoint", () => {
  it.each<[string, NodeJS.ProcessEnv, string]>([
    ["hosted default", {}, "https://socialfanout.com"],
    ["explicit base", { FANOUT_API_BASE_URL: "https://custom.example" }, "https://custom.example"],
    ["legacy base", { POSTFIZZ_API_BASE_URL: "http://localhost:4567" }, "http://localhost:4567"],
    ["modern override precedence", { FANOUT_API_BASE_URL: "https://custom.example", POSTFIZZ_API_BASE_URL: "https://legacy.example" }, "https://custom.example"],
    ["padded explicit base", { FANOUT_API_BASE_URL: "  https://custom.example  " }, "https://custom.example"],
    // Blank overrides count as unset. An empty string passed through would
    // make the server fall back to http://localhost:3000.
    ["explicit empty base", { FANOUT_API_BASE_URL: "" }, "https://socialfanout.com"],
    ["whitespace-only explicit base", { FANOUT_API_BASE_URL: "   " }, "https://socialfanout.com"],
    ["explicit empty base beside a legacy base", { FANOUT_API_BASE_URL: "", POSTFIZZ_API_BASE_URL: "https://legacy.example" }, "https://legacy.example"],
    ["legacy empty base", { POSTFIZZ_API_BASE_URL: "" }, "https://socialfanout.com"],
    ["both bases empty", { FANOUT_API_BASE_URL: "", POSTFIZZ_API_BASE_URL: " " }, "https://socialfanout.com"],
  ])("resolves %s, treating blank overrides as unset", (_name, env, expected) => {
    const result = spawnSync(
      process.execPath,
      [join(fixtureRoot, "bin/socialfanout-mcp.mjs")],
      { env, encoding: "utf8", timeout: 5_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ baseUrl: expected });
  });

  it("keeps the canonical source runner's local default", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--import", join(fixtureRoot, "fetch-stub.mjs"),
        "--import", import.meta.resolve("tsx"),
        fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url)),
      ],
      {
        env: { FANOUT_API_KEY: "synthetic-entrypoint-test-key" },
        encoding: "utf8",
        timeout: 5_000,
        input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fanout_health", arguments: {} } })}\n`,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const response = JSON.parse(result.stdout);
    expect(JSON.parse(response.result.content[0].text)).toEqual({
      url: "http://localhost:3000/health",
    });
  });
});
