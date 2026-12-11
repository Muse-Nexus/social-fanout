import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

describe("Railway deployment teardown contract", () => {
  it("uses schema-aware readiness and gives the old process time to drain", () => {
    const railway = JSON.parse(
      readFileSync(new URL("../railway.json", import.meta.url), "utf8"),
    ) as {
      deploy?: {
        drainingSeconds?: number;
        healthcheckPath?: string;
        overlapSeconds?: number;
      };
    };

    expect(railway.deploy?.healthcheckPath).toBe("/health/ready");
    expect(railway.deploy?.overlapSeconds).toBe(0);
    expect(railway.deploy?.drainingSeconds).toBe(15);
  });
});
