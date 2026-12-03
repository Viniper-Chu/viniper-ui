import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { REASONING_LEVELS } from "../../src/core/reasoning-levels";

test("browser ticks, compiled Runtime and Python follow the same scale and retain local auto history", () => {
  const ui = join(process.cwd(), "resources/viniper-ui");
  const { effortControl } = require(join(ui, "static/v2/effort.js"));
  const html = effortControl({ reasoning_options: ["low", "high"], default_reasoning: "low" }, "high");
  const ticks = [...(html as string).matchAll(/<button type="button" data-effort="([^"]+)"[^>]*>/gu)];
  assert.deepEqual(ticks.filter(match => match[1] !== "auto").map(match => match[1]), REASONING_LEVELS);
  assert.ok(ticks.find(match => match[1] === "xhigh")?.[0].includes("disabled"));
  const code = `
import json,sys
sys.path.insert(0,sys.argv[1])
from local_agent_contract import REASONING_LEVELS, effective_turn_effort
policy = {"reasoning_options": list(REASONING_LEVELS)+["auto"], "normal_reasoning":"medium"}
session = {"messages":[{"role":"assistant"}],"locked_local_auto_effort":"high"}
assert effective_turn_effort("auto","你好",policy,session) == "high"
assert effective_turn_effort("auto","你好",policy,session,group_member=True) == "none"
assert session["locked_local_auto_effort"] == "high"
assert effective_turn_effort("minimal","你好",policy,session) == "minimal" and "locked_local_auto_effort" not in session
assert effective_turn_effort("auto","请证明",policy,session) == "high"
print(json.dumps(REASONING_LEVELS))
`;
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-B", "-c", code, ui], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), REASONING_LEVELS);
});
