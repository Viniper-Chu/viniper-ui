import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

test("native context and cumulative usage share aliases but respect distinct accounting boundaries", () => {
  const code = `
import sys
sys.path.insert(0,sys.argv[1])
from daily_usage import extract_usage
from turn_usage import read_turn_usage, reconcile_usage
from context_usage import _usage_from_event
from token_counters import token_counts
frame = {
    "usage": {"input_tokens": 5, "inputTokens": 500, "outputTokens": 7},
    "modelUsage": {"a": {"inputTokens": 3, "cacheReadInputTokens": 4}, "b": {"input_tokens": 3}},
    "context_window": {"current_usage": {"inputTokens": 1, "cacheCreationInputTokens": 2}}
}
assert extract_usage(frame) == {"input_tokens": 6, "output_tokens": 7, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 4}
turn = reconcile_usage(None, read_turn_usage(frame))
assert turn["total_tokens"] == 17 and reconcile_usage(turn, read_turn_usage(frame)) == turn
window, metadata = _usage_from_event(frame)
assert token_counts(window)["input_tokens"] == 1 and metadata == frame["context_window"]
assert token_counts({"input_tokens":"invalid","inputTokens":8,"output_tokens":-1})["input_tokens"] == 0
assert extract_usage({}) is None
disjoint = extract_usage({"usage":{"prompt_tokens":100,"prompt_cache_hit_tokens":80,"prompt_cache_miss_tokens":20,"completion_tokens":5}})
assert disjoint == {"input_tokens":20,"cache_read_input_tokens":80,"cache_creation_input_tokens":0,"output_tokens":5}
assert reconcile_usage(None, read_turn_usage({"usage":disjoint}))["total_tokens"] == 105
`;
  const result = spawnSync(process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", "-c", code, join(process.cwd(), "resources/viniper-ui")], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("a metering write failure preserves the tool turn and the latest recoverable reading", () => {
  const windows = process.platform === "win32";
  const result = spawnSync(windows ? "py" : "python3", [
    ...(windows ? ["-3"] : []), "-I", "-B", "tests/fixtures/native-usage-check.py",
  ], { encoding: "utf8", timeout: 20_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
