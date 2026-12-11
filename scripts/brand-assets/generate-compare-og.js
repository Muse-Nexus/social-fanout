// Generate a 1200x630 comparison card from the canonical Relay artwork.
// Uses the installed offline Inkscape renderer; no native canvas binding or font fetch.
// Usage: node scripts/brand-assets/generate-compare-og.js <slug> "<Competitor>" <#tileHex> <Letter>
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const [, , slug = "postiz", competitor = "Postiz", tile = "#6a35d9", suppliedLetter] = process.argv;
if (!/^[a-z0-9-]+$/.test(slug) || !/^#[0-9a-f]{6}$/i.test(tile)) throw new Error("Invalid card name or tile color");
const escape = s => s.replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"})[c]);
const letter = escape((suppliedLetter || competitor[0] || "?").toUpperCase());
const svg = readFileSync(resolve(root, "public/assets/social-fanout-lockup-reverse.svg"), "utf8");
const lockup = svg.slice(svg.indexOf(">") + 1, svg.lastIndexOf("</svg>"));
const card = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-labelledby="title desc">
<title id="title">Social Fanout compared with ${escape(competitor)}</title><desc id="desc">An honest comparison. One fan-out call, a result for each target.</desc>
<defs><radialGradient id="glow"><stop stop-color="#00ACAC" stop-opacity=".12"/><stop offset="1" stop-color="#000000" stop-opacity="0"/></radialGradient></defs>
<rect width="1200" height="630" fill="#000000"/><rect width="1200" height="630" fill="url(#glow)"/>
<g transform="translate(70 48)" color="#DFDEDC">${lockup}</g>
<g font-family="Arial, Helvetica, sans-serif" fill="#DFDEDC" font-weight="400">
<text x="70" y="168" font-family="'Courier New', monospace" font-size="16" letter-spacing="3" fill="#A6A7A2">COMPARISON</text>
<g transform="translate(70 175) scale(.9)" color="#DFDEDC">${lockup}</g>
<text x="300" y="205" font-size="19" fill="#A6A7A2">vs</text>
<rect x="334" y="178" width="34" height="34" rx="9.52" fill="${tile}"/>
<text x="351" y="196.36" dominant-baseline="middle" text-anchor="middle" font-size="21" font-weight="700" fill="#ffffff">${letter}</text>
<text x="380" y="205" font-size="30">${escape(competitor)}</text>
<text x="70" y="330" font-size="72">An honest</text><text x="70" y="410" font-size="72" fill="#00ACAC">comparison.</text>
<text x="70" y="466" font-size="24" fill="#A6A7A2">One fan-out call · a result for each target.</text>
<text x="1130" y="586" font-family="'Courier New', monospace" font-size="16" text-anchor="end" fill="#00ACAC">socialfanout.com</text>
</g></svg>`;
const temp = mkdtempSync(join(tmpdir(), "sf-compare-card-"));
const output = resolve(root, "public/og", `compare-${slug}.png`);
try {
 const source = join(temp, "card.svg");writeFileSync(source, card);
 execFileSync("inkscape", [source, "--export-type=png", "--export-width=1200", "--export-height=630", `--export-filename=${output}`], {stdio:"inherit"});
 console.log(`wrote ${output}`);
} finally {rmSync(temp, {recursive:true,force:true});}
