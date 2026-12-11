import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { claimsLedgerHits } from "./claims-ledger-forbidden-strings-fixture.js";
import { MCPB_DOWNLOAD_PATH, MCPB_SHA256 } from "./mcpb-release.js";

// The hosted archive and public npm 0.1.7 were verified to have identical bytes.
// Keep installs pinned; unversioned/latest commands can drift independently.
const HOSTED_VERSION = "0.1.7";
const MCPB_DOWNLOAD_REFERENCE = `${MCPB_DOWNLOAD_PATH}?v=relay-20261102`;
const MCPB_DOWNLOAD_REFERENCE_PATTERN = MCPB_DOWNLOAD_REFERENCE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const UNSAFE_VERSION = "0.1.1";
const HOSTED_URL = `https://socialfanout.com/downloads/socialfanout-mcp-${HOSTED_VERSION}.tgz`;
const HOSTED_PACKAGE = `--package=${HOSTED_URL}`;
const HOSTED_SHA256 = "64860f9afd359b05619b48bbf4f112d0595baa7d84eb44a82b9cf701f2c4958a";
const HOSTED_INTEGRITY =
  "sha512-CY2h3aP+eAstDtIcMQ63VSAK2Bk11rNq6+E7fLgQLXDk6GEo3bjAD1hZTkNG0bJdHyW72GnP3pDllKsKgIsc5A==";
// Every public install path, counted per file, so no single one can drift.
const EXPECTED_INSTALLS: Record<string, number> = {
  "public/quickstart.html": 2,
  "public/agents.html": 1,
  "public/docs/quickstart.md": 2,
  "public/docs/api.md": 1,
  "public/llms-full.txt": 1,
  "README.md": 1,
};
const EXPECTED_DOWNLOADS: Record<string, number> = {
  "public/quickstart.html": 1,
  "public/docs/quickstart.md": 1,
  "public/docs/api.md": 1,
};
// The Claude Desktop extension download, counted per file the same way. Each
// link must show the bundle's pinned SHA-256 right after it.
const EXPECTED_MCPB_LINKS: Record<string, number> = {
  "public/quickstart.html": 1,
  "public/agents.html": 1,
  "public/docs/quickstart.md": 1,
};
// Inspect both shell commands and local MCP argument arrays for exact pins.
const NPM_NAME_INSTALLS = [
  /npx\s+(?:-y\s+)?(socialfanout-mcp(?:@[^\s`<"']+)?)/g,
  /\[\s*"-y",\s*"(socialfanout-mcp(?:@[^"]*)?)"/g,
];
const PINNED_NPM_COMMAND = `npx -y socialfanout-mcp@${HOSTED_VERSION}`;
const CURSOR_CONFIG = {
  command: "npx",
  args: ["-y", HOSTED_PACKAGE, "socialfanout-mcp"],
  env: { FANOUT_API_KEY: "your-fanout-api-key" },
};

function publicFile(path: string): string {
  return readFileSync(join(process.cwd(), "public", path), "utf8");
}

function repositoryFile(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}

// Internal documentation is kept out of the public source tree. Where it is
// present it is held to the same wording; where it is absent there is nothing
// to check.
function presentInThisTree(path: string): boolean {
  return !path.startsWith("docs/") || existsSync(join(process.cwd(), path));
}

function publicTextFiles(dir = join(process.cwd(), "public")): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return publicTextFiles(path);
    return /\.(html|md|txt)$/.test(name) ? [relative(process.cwd(), path)] : [];
  });
}

function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function plainText(value: string): string {
  return decodeEntities(value.replace(/<[^>]+>/g, "")).replace(/`/g, "").replace(/\s+/g, " ").trim();
}

function codeBlocks(html: string): string[] {
  return [...html.matchAll(/<pre[^>]*>(?:<code>)?([\s\S]*?)(?:<\/code>)?<\/pre>/g)].map(
    (match) => decodeEntities(match[1].replace(/<[^>]+>/g, "")),
  );
}

function oneLine(value: string): string {
  return value.replace(/\\\n/g, " ").replace(/\s+/g, " ").trim();
}

describe("public install paths and claims", () => {
  it("never points customers at a private source checkout or stale claims", () => {
    // Case-sensitive bans for strings that were once live and wrong.
    // The repository is private, so no public page may offer a source runner.
    const banned = [
      "npm --silent run mcp",
      "npm run mcp",
      '"run", "mcp"',
      "/absolute/path/to/social-publisher-api",
      "Fan out everywhere",
      "$9.99",
      "$11.99",
      "$119.90",
      "open white-label",
      "10 linked posts",
    ];
    const pages = publicTextFiles();
    expect(pages).toEqual(expect.arrayContaining(["public/docs/quickstart.md", "public/docs/agents.md"]));
    for (const page of pages) {
      const source = repositoryFile(page);
      for (const phrase of banned) {
        expect(`${page}: ${source.includes(phrase) ? phrase : "ok"}`).toBe(`${page}: ok`);
      }
    }
  });

  it("gives /agents a working Claude Code install on the hosted package", () => {
    const block = codeBlocks(publicFile("agents.html")).find((code) =>
      code.includes("claude mcp add"),
    );
    expect(block).toBeDefined();
    expect(oneLine(block!)).toContain(
      `claude mcp add --env FANOUT_API_KEY=your-fanout-api-key --transport stdio socialfanout -- npx -y ${HOSTED_PACKAGE} socialfanout-mcp`,
    );
  });

  it("offers Claude Code and Cursor installs that match the Claude Desktop config", () => {
    const html = publicFile("quickstart.html");
    const desktop = JSON.parse(
      codeBlocks(html).find((code) => code.includes('"mcpServers"'))!,
    ).mcpServers.socialfanout;

    const claudeCode = codeBlocks(html).find((code) => code.includes("claude mcp add"));
    expect(oneLine(claudeCode!)).toBe(
      `claude mcp add --env FANOUT_API_KEY=${desktop.env.FANOUT_API_KEY} --transport stdio socialfanout -- ${desktop.command} ${desktop.args.join(" ")}`,
    );

    const link = decodeEntities(
      html.match(/href="(cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?[^"]+)"/)![1],
    );
    const url = new URL(link);
    expect(url.searchParams.get("name")).toBe("socialfanout");
    const cursorConfig = JSON.parse(
      Buffer.from(url.searchParams.get("config")!, "base64").toString("utf8"),
    );
    expect(cursorConfig).toEqual(desktop);
    expect(cursorConfig.env.FANOUT_API_KEY).toBe("your-fanout-api-key");
  });

  it(`encodes the Cursor deeplink from the exact ${HOSTED_VERSION} install JSON`, () => {
    const html = publicFile("quickstart.html");
    const link = decodeEntities(
      html.match(/href="(cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?[^"]+)"/)![1],
    );
    const encoded = new URL(link).searchParams.get("config")!;
    // Plain base64 must survive query parsing: a "+" would decode as a space.
    expect(encoded).toMatch(/^[A-Za-z0-9/=]+$/);
    expect(encoded).toBe(Buffer.from(JSON.stringify(CURSOR_CONFIG), "utf8").toString("base64"));
    const decoded = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    expect(decoded.args[1]).toBe(`--package=${HOSTED_URL}`);
  });

  it(`keeps the hosted ${HOSTED_VERSION} paths and permits only the reviewed npm pin`, () => {
    const surfaces = [...publicTextFiles(), "README.md"];
    const target = `socialfanout-mcp-${HOSTED_VERSION}.tgz`;
    const installs: Record<string, number> = {};
    const downloads: Record<string, number> = {};
    const stale: string[] = [];
    for (const path of surfaces) {
      const source = repositoryFile(path);
      for (const match of source.matchAll(/--package=https:\/\/socialfanout\.com\/downloads\/(socialfanout-mcp-[^"\s]+?\.tgz)/g)) {
        installs[path] = (installs[path] ?? 0) + 1;
        if (match[1] !== target) stale.push(`${path}: ${match[1]}`);
      }
      for (const match of source.matchAll(/\]\(\/downloads\/(socialfanout-mcp-[^)]+\.tgz)\)|href="\/downloads\/(socialfanout-mcp-[^"]+\.tgz)"/g)) {
        downloads[path] = (downloads[path] ?? 0) + 1;
        if ((match[1] ?? match[2]) !== target) stale.push(`${path}: ${match[1] ?? match[2]}`);
        const start = match.index ?? 0;
        const following = plainText(source.slice(start, start + 800));
        expect(`${path}: ${following.includes(PINNED_NPM_COMMAND) ? "pinned npm option" : "missing option"}`).toBe(
          `${path}: pinned npm option`,
        );
      }
      const decoded = decodeEntities(source);
      for (const pattern of NPM_NAME_INSTALLS) {
        for (const match of decoded.matchAll(pattern)) {
          expect(`${path}: ${match[1]}`).toBe(`${path}: socialfanout-mcp@${HOSTED_VERSION}`);
        }
      }
    }
    expect(installs).toEqual(EXPECTED_INSTALLS);
    expect(downloads).toEqual(EXPECTED_DOWNLOADS);
    expect(stale).toEqual([]);
    for (const path of ["public/llms-full.txt", "public/docs/api.md"]) {
      expect(oneLine(repositoryFile(path))).toContain(
        `claude mcp add --env FANOUT_API_KEY=your-fanout-api-key --transport stdio socialfanout -- npx -y ${HOSTED_PACKAGE} socialfanout-mcp`,
      );
      expect(repositoryFile(path)).not.toContain("npm run mcp");
    }
  });

  it("links the Claude Desktop extension from /quickstart, /agents and the Markdown guide with its SHA-256", () => {
    const surfaces = [...publicTextFiles(), "README.md"];
    const links: Record<string, number> = {};
    const stale: string[] = [];
    for (const path of surfaces) {
      const source = repositoryFile(path);
      for (const match of source.matchAll(/[\w.-]+\.mcpb\b/g)) {
        if (match[0] !== "socialfanout.mcpb") stale.push(`${path}: ${match[0]}`);
      }
      for (const match of source.matchAll(/href="([^"]*\.mcpb(?:\?[^"]*)?)"|\]\(([^)]*\.mcpb(?:\?[^)]*)?)\)/g)) {
        links[path] = (links[path] ?? 0) + 1;
        expect(`${path}: ${match[1] ?? match[2]}`).toBe(`${path}: ${MCPB_DOWNLOAD_REFERENCE}`);
        const start = match.index ?? 0;
        const following = plainText(source.slice(start, start + 1200));
        expect(`${path}: ${following.includes(`SHA-256 ${MCPB_SHA256}`) || following.includes(`SHA256: ${MCPB_SHA256}`) ? "sha256 shown" : "missing sha256"}`).toBe(
          `${path}: sha256 shown`,
        );
      }
    }
    expect(links).toEqual(EXPECTED_MCPB_LINKS);
    expect(stale).toEqual([]);
    for (const page of ["quickstart.html", "agents.html"]) {
      expect(publicFile(page)).toMatch(
        new RegExp(`<a (?:class="[^"]+" )?href="${MCPB_DOWNLOAD_REFERENCE_PATTERN}" download(?: class="[^"]+")?>Install in Claude Desktop</a>`),
      );
    }
  });

  it(`pins the hosted ${HOSTED_VERSION} archive bytes and keeps the older archives in place`, () => {
    const bytes = readFileSync(join(process.cwd(), "public", "downloads", `socialfanout-mcp-${HOSTED_VERSION}.tgz`));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(HOSTED_SHA256);
    expect(`sha512-${createHash("sha512").update(bytes).digest("base64")}`).toBe(HOSTED_INTEGRITY);
    for (const version of ["0.1.3", "0.1.4", "0.1.5", "0.1.6"]) {
      expect(statSync(join(process.cwd(), "public", "downloads", `socialfanout-mcp-${version}.tgz`)).size).toBeGreaterThan(0);
    }
    for (const path of ["README.md", "docs/qa.md", "public/docs/quickstart.md"].filter(presentInThisTree)) {
      expect(repositoryFile(path)).toContain(HOSTED_SHA256);
    }
  });

  it("keeps the no-dryRun warning for clients still pinned to 0.1.1", () => {
    expect(repositoryFile("public/docs/agents.md")).toContain(`socialfanout-mcp@${UNSAFE_VERSION}`);
    // The quickstart pages are linked from posts, so they name the release
    // without the "name@version" string the literal truth scan flags.
    for (const path of ["public/quickstart.html", "public/docs/quickstart.md"]) {
      expect(plainText(repositoryFile(path))).toContain(
        `older npm release (socialfanout-mcp version ${UNSAFE_VERSION}) for a no-send test`,
      );
    }
  });

  it("keeps literal truth-scan strings off the quickstart pages that posts link to", () => {
    // The truth scan is literal, so a negated sentence ("does not ...") still
    // counts as a hit. Limits on these pages are written without the scanned
    // words. tests/claims-ledger-literal-scan.test.ts covers every linked page.
    for (const path of ["public/quickstart.html", "public/docs/quickstart.md"]) {
      const hits = claimsLedgerHits(repositoryFile(path));
      expect(`${path}: ${hits.join(", ") || "clean"}`).toBe(`${path}: clean`);
    }
  });

  it("tells people on an older MCP version to remove it and add it again", () => {
    const addCommand = `claude mcp add --env FANOUT_API_KEY=your-fanout-api-key --transport stdio socialfanout -- npx -y ${HOSTED_PACKAGE} socialfanout-mcp`;
    for (const path of ["public/quickstart.html", "public/docs/quickstart.md"]) {
      const text = plainText(repositoryFile(path));
      const start = text.indexOf("Already installed an older version?");
      expect(`${path}: ${start >= 0 ? "note" : "missing note"}`).toBe(`${path}: note`);
      const note = text.slice(start);
      expect(note).toContain(`To move to ${HOSTED_VERSION}:`);
      expect(note).toContain("claude mcp remove socialfanout");
      // Claude Code saves servers per project by default, so remove only finds
      // the entry from the folder where it was first added.
      expect(note).toContain("project folder where you first added Social Fanout");
      expect(note).toContain("claude mcp remove socialfanout -s user");
      // `claude mcp get` prints the stored FANOUT_API_KEY in plain text;
      // `claude mcp list` shows the package URL without the environment.
      expect(note).not.toContain("claude mcp get");
      expect(note).toContain(`claude mcp list shows the package URL each server runs; it should end in socialfanout-mcp-${HOSTED_VERSION}.tgz.`);
      expect(note).toContain("Claude Desktop:");
      expect(note).toContain("Cursor:");
    }
    // The HTML note points back at the page's own add command; the Markdown
    // guide has no other Claude Code command, so it carries the full one.
    const markdown = repositoryFile("public/docs/quickstart.md");
    const upgrade = markdown.slice(markdown.indexOf("### Already installed an older version?"));
    expect(oneLine(upgrade)).toContain(`claude mcp remove socialfanout ${addCommand}`);
    expect(plainText(repositoryFile("public/quickstart.html"))).toContain(
      "run claude mcp remove socialfanout, then run the claude mcp add command above again.",
    );
  });

  it("emits lp_view and lp_cta_click on the pages we send people to", () => {
    const pages: Record<string, string> = {
      "agents.html": "agents-v1",
      "quickstart.html": "quickstart-v1",
      "compare.html": "compare-v1",
      "faq.html": "faq-v1",
      "social-fanout-vs-ayrshare.html": "vs-ayrshare-v1",
      "social-fanout-vs-blotato.html": "vs-blotato-v1",
      "social-fanout-vs-buffer.html": "vs-buffer-v1",
      "social-fanout-vs-hootsuite.html": "vs-hootsuite-v1",
      "social-fanout-vs-postiz.html": "vs-postiz-v1",
    };
    for (const [page, variant] of Object.entries(pages)) {
      const source = publicFile(page);
      expect(variant).toMatch(/^[a-z0-9_-]{1,40}$/);
      const attribution = source.search(/<script src="\/attribution\.js[^"]*"/);
      const telemetry = source.indexOf(
        `<script src="/lander-telemetry.js" data-variant="${variant}" defer></script>`,
      );
      expect(`${page} attribution.js`).toBe(attribution >= 0 ? `${page} attribution.js` : "missing");
      expect(telemetry).toBeGreaterThan(attribution);
    }
    const script = publicFile("lander-telemetry.js");
    expect(script).toContain('beacon("lp_view"');
    expect(script).toContain('beacon("lp_cta_click"');
  });
});
