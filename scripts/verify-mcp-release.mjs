#!/usr/bin/env node
// Checks that a socialfanout-mcp release is ready to publish, byte for byte.
// .github/workflows/release-mcp.yml runs it before `npm publish`. Run it
// locally from the repository root with:
//
//   node scripts/verify-mcp-release.mjs 0.1.6
//
// The requested version must equal:
//   - CURRENT_RELEASE in tests/mcp-package-release.test.ts
//   - the version in packages/socialfanout-mcp/package.json
//   - the version in packages/socialfanout-mcp/server.json and its npm package
//   - the package.json inside the committed archive
// public/downloads/socialfanout-mcp-<version>.tgz must match the
// CURRENT_RELEASE_SHA256 and CURRENT_RELEASE_INTEGRITY pins in that test file.
//
// On success it prints the pins, and under GitHub Actions it writes version,
// tarball, sha256, integrity and mcp_name to $GITHUB_OUTPUT. It needs Node 18+
// and tar. It uses no network and no dependencies. `--root <dir>` points it at
// another checkout (the tests use this).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "socialfanout-mcp";
const PIN_FILE = "tests/mcp-package-release.test.ts";
const PACKAGE_DIR = "packages/socialfanout-mcp";
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

function fail(message) {
  console.error(`verify-mcp-release: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--root") {
      const value = argv[index + 1];
      if (!value) fail("--root needs a directory");
      root = resolve(value);
      index += 1;
    } else {
      positional.push(argv[index]);
    }
  }
  if (positional.length !== 1) fail("usage: node scripts/verify-mcp-release.mjs <version> [--root <dir>]");
  return { root, version: positional[0] };
}

function readPin(source, name, pattern) {
  const match = source.match(new RegExp(`^const ${name} =\\s*"(${pattern})";`, "m"));
  if (!match) fail(`${PIN_FILE} has no ${name} pin`);
  return match[1];
}

function readJson(root, path) {
  const full = join(root, path);
  if (!existsSync(full)) fail(`${path} is missing`);
  return JSON.parse(readFileSync(full, "utf8"));
}

function expectEqual(label, actual, expected) {
  if (actual !== expected) fail(`${label} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

const { root, version } = parseArgs(process.argv.slice(2));
if (!VERSION_PATTERN.test(version)) fail(`version must look like 1.2.3, got ${JSON.stringify(version)}`);

const pinSource = readFileSync(join(root, PIN_FILE), "utf8");
const pins = {
  version: readPin(pinSource, "CURRENT_RELEASE", "\\d+\\.\\d+\\.\\d+"),
  sha256: readPin(pinSource, "CURRENT_RELEASE_SHA256", "[0-9a-f]{64}"),
  integrity: readPin(pinSource, "CURRENT_RELEASE_INTEGRITY", "sha512-[A-Za-z0-9+/]{86}=="),
};
expectEqual(`CURRENT_RELEASE in ${PIN_FILE}`, pins.version, version);

const source = readJson(root, `${PACKAGE_DIR}/package.json`);
expectEqual(`name in ${PACKAGE_DIR}/package.json`, source.name, PACKAGE_NAME);
expectEqual(`version in ${PACKAGE_DIR}/package.json`, source.version, version);

const registry = readJson(root, `${PACKAGE_DIR}/server.json`);
expectEqual(`version in ${PACKAGE_DIR}/server.json`, registry.version, version);
expectEqual(`name in ${PACKAGE_DIR}/server.json`, registry.name, source.mcpName);
if (!Array.isArray(registry.packages) || registry.packages.length !== 1) {
  fail(`${PACKAGE_DIR}/server.json must list exactly one package`);
}
const [registryPackage] = registry.packages;
expectEqual("server.json package registryType", registryPackage.registryType, "npm");
expectEqual("server.json package identifier", registryPackage.identifier, PACKAGE_NAME);
expectEqual("server.json package version", registryPackage.version, version);

const tarball = `public/downloads/${PACKAGE_NAME}-${version}.tgz`;
const tarballPath = join(root, tarball);
if (!existsSync(tarballPath)) fail(`${tarball} is missing`);
const bytes = readFileSync(tarballPath);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
expectEqual(`sha256 of ${tarball}`, sha256, pins.sha256);
expectEqual(`integrity of ${tarball}`, integrity, pins.integrity);

let packaged;
try {
  packaged = JSON.parse(execFileSync("tar", ["-xzOf", tarballPath, "package/package.json"], { encoding: "utf8" }));
} catch (error) {
  fail(`could not read package/package.json from ${tarball}: ${error instanceof Error ? error.message : error}`);
}
expectEqual(`name inside ${tarball}`, packaged.name, PACKAGE_NAME);
expectEqual(`version inside ${tarball}`, packaged.version, version);
expectEqual(`mcpName inside ${tarball}`, packaged.mcpName, registry.name);
if (packaged.private) fail(`${tarball} is marked private`);

const outputs = { version, tarball: `./${tarball}`, sha256, integrity, mcp_name: registry.name };
for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
}
console.log(`verify-mcp-release: ${PACKAGE_NAME} ${version} matches every pin.`);
