import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

describe("production deployment contract", () => {
  it("pins the supported Node runtime and schema-aware Railway gate", () => {
    const packageJson = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { engines?: { node?: string } };
    const railway = JSON.parse(
      readFileSync(new URL("../railway.json", import.meta.url), "utf8"),
    ) as {
      build?: { buildCommand?: string };
      deploy?: {
        drainingSeconds?: number;
        healthcheckPath?: string;
        overlapSeconds?: number;
      };
    };

    expect(packageJson.engines?.node).toBe("22.x");
    expect(railway.build?.buildCommand).toContain("npm install --include=dev");
    expect(railway.build?.buildCommand).toContain("npm run build");
    expect(railway.deploy?.healthcheckPath).toBe("/health/ready");
    expect(railway.deploy?.overlapSeconds).toBe(0);
    expect(railway.deploy?.drainingSeconds).toBe(15);
  });
});
