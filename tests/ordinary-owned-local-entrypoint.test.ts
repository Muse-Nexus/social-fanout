import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const harness = "tests/postgres/ordinary_owned_media.py";

function runPython(args: string[], hosted = false) {
  return spawnSync("python3", args, {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { PATH: process.env.PATH, LANG: "C", ...(hosted ? { GITHUB_ACTIONS: "true" } : {}) },
    timeout: 10_000,
  });
}

describe("ordinary-owned proof entrypoint", () => {
  it("refuses implicit local execution before starting a database", () => {
    const result = runPython([harness]);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("REFUSED:");
  });

  it("rejects unknown and abbreviated local flags", () => {
    for (const flag of ["--local", "--unsafe"]) {
      const result = runPython([harness, flag]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("unrecognized arguments");
    }
  });

  it.each([false, true])("preserves the isolated suite boundary (hosted=%s)", (hosted) => {
    const result = runPython(["-c", `
import runpy, sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path.cwd() / "tests/postgres"))
module = runpy.run_path("${harness}", run_name="entrypoint_contract")
with patch.object(module["h"], "run_suite") as isolated:
    assert module["main"](${hosted ? "[]" : '["--local-disposable"]'}) == 0
    isolated.assert_called_once_with(module["exercise"])
`], hosted);
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
