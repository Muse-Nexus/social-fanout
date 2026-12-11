import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read at module load time so startup fails loudly if file is missing
const HTML = readFileSync(join(__dirname, "ui.html"), "utf8");

export function dashboardHtml(): string {
  return HTML;
}
