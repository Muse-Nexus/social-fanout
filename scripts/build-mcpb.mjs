#!/usr/bin/env node
// Builds public/downloads/socialfanout.mcpb, the Claude Desktop extension, from
// the committed socialfanout-mcp 0.1.7 archive plus the manifest and README in
// packages/socialfanout-mcpb and the site icon. The official
// @anthropic-ai/mcpb CLI (pinned below, run through npx) validates the
// manifest and packs the bundle. scripts/mcpb-reproducible.cjs pins the pack's
// clock and file order, so the same inputs always give the same bytes.
//
//   node scripts/build-mcpb.mjs          rebuild and write the download
//   node scripts/build-mcpb.mjs --check  rebuild and fail unless it matches the committed download
//
// Needs Node 18+, npm and tar on macOS or Linux, plus network access for npx.
// After an intended change, update MCPB_SHA256 in tests/mcpb-release.ts and the
// SHA-256 shown on /quickstart, /agents and /docs/quickstart.md.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_VERSION = "0.1.7";
const SERVER_ARCHIVE = join(ROOT, "public/downloads", `socialfanout-mcp-${SERVER_VERSION}.tgz`);
const SERVER_ARCHIVE_SHA256 = "64860f9afd359b05619b48bbf4f112d0595baa7d84eb44a82b9cf701f2c4958a";
// Every file in the archive. The archive README is replaced by the extension README.
const ARCHIVE_ENTRIES = [
  "package/LICENSE",
  "package/README.md",
  "package/bin/socialfanout-mcp.mjs",
  "package/dist/fanout-client.js",
  "package/dist/server.js",
  "package/package.json",
];
const SERVER_FILES = ["LICENSE", "bin/socialfanout-mcp.mjs", "dist/fanout-client.js", "dist/server.js", "package.json"];
const EXTENSION_DIR = join(ROOT, "packages/socialfanout-mcpb");
const ICON = join(ROOT, "public/icon-512.png");
const OUTPUT = join(ROOT, "public/downloads/socialfanout.mcpb");
const PRELOAD = join(ROOT, "scripts/mcpb-reproducible.cjs");
// The CLI and its zip library, pinned so a new release cannot change the bytes.
const NPX_PACKAGES = ["--package=@anthropic-ai/mcpb@2.1.2", "--package=fflate@0.8.3"];
// 1985-10-26T08:15:00Z, the same fixed time npm stamps on package archives.
const SOURCE_DATE_EPOCH = "499162500";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function fail(message) {
  console.error(`build-mcpb: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: "inherit", ...options });
}

function normalizeModes(dir) {
  chmodSync(dir, 0o755);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) normalizeModes(path);
    else chmodSync(path, 0o644);
  }
}

const check = process.argv.includes("--check");
const unknown = process.argv.slice(2).filter((arg) => arg !== "--check");
if (unknown.length > 0) fail(`unknown argument ${unknown.join(" ")}`);

const archive = readFileSync(SERVER_ARCHIVE);
if (sha256(archive) !== SERVER_ARCHIVE_SHA256) {
  fail(`${relative(ROOT, SERVER_ARCHIVE)} does not match its pinned SHA-256`);
}
const manifest = JSON.parse(readFileSync(join(EXTENSION_DIR, "manifest.json"), "utf8"));
if (manifest.version !== SERVER_VERSION) {
  fail(`manifest version ${manifest.version} must match the packaged server ${SERVER_VERSION}`);
}

const work = mkdtempSync(join(tmpdir(), "socialfanout-mcpb-"));
try {
  const extracted = join(work, "extracted");
  const stage = join(work, "socialfanout");
  mkdirSync(extracted);
  const entries = execFileSync("tar", ["-tzf", SERVER_ARCHIVE], { encoding: "utf8" })
    .trim()
    .split("\n")
    .sort();
  if (JSON.stringify(entries) !== JSON.stringify(ARCHIVE_ENTRIES)) {
    fail(`unexpected archive entries: ${entries.join(", ")}`);
  }
  run("tar", ["-xzf", SERVER_ARCHIVE, "-C", extracted]);
  const serverPackage = JSON.parse(readFileSync(join(extracted, "package/package.json"), "utf8"));
  if (serverPackage.version !== SERVER_VERSION) fail(`archive package.json is ${serverPackage.version}`);

  for (const file of SERVER_FILES) {
    mkdirSync(dirname(join(stage, file)), { recursive: true });
    copyFileSync(join(extracted, "package", file), join(stage, file));
  }
  copyFileSync(join(EXTENSION_DIR, "manifest.json"), join(stage, "manifest.json"));
  copyFileSync(join(EXTENSION_DIR, "README.md"), join(stage, "README.md"));
  copyFileSync(ICON, join(stage, "icon.png"));
  normalizeModes(stage);

  run("npx", ["--yes", ...NPX_PACKAGES, "--", "mcpb", "validate", join(stage, "manifest.json")]);

  const packed = join(work, "socialfanout.mcpb");
  // NODE_OPTIONS is set inside the npx shell so the preload reaches only the
  // CLI process, never npm itself.
  run("npx", ["--yes", ...NPX_PACKAGES, "-c", 'NODE_OPTIONS="--require \\"$MCPB_PRELOAD\\"" mcpb pack "$MCPB_STAGE" "$MCPB_OUTPUT"'], {
    env: {
      ...process.env,
      MCPB_PRELOAD: PRELOAD,
      MCPB_STAGE: stage,
      MCPB_OUTPUT: packed,
      SOURCE_DATE_EPOCH,
      TZ: "UTC",
    },
  });

  const bytes = readFileSync(packed);
  const digest = sha256(bytes);
  if (check) {
    const committed = sha256(readFileSync(OUTPUT));
    console.log(`\nrebuilt   ${digest}\ncommitted ${committed}`);
    if (digest !== committed) fail("the rebuilt bundle differs from public/downloads/socialfanout.mcpb");
    console.log("build-mcpb: the committed bundle is reproducible.");
  } else {
    writeFileSync(OUTPUT, bytes);
    console.log(`\nwrote ${relative(ROOT, OUTPUT)} (${bytes.length} bytes)\nsha256 ${digest}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
