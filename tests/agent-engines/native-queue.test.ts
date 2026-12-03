import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("desktop queue mutations and dispatch recovery preserve the durable FIFO", () => {
  const windows = process.platform === "win32";
  const result = spawnSync(windows ? "py" : "python3", [
    ...(windows ? ["-3"] : []), "-I", "-B", "tests/fixtures/native-queue-check.py",
  ], { encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
