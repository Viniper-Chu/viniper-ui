import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

test("native turn projection keeps ordered output, elapsed thinking, updated plan position and terminal tool status", () => {
  const code = `
import sys
sys.path.insert(0,sys.argv[1])
from live_assistant_transcript import LiveAssistantTranscript, finalize_transcript_segments
now = [0.0]
turn = LiveAssistantTranscript(0.0, clock=lambda: now[0])
turn.begin_thinking()
turn.append("thinking", "分析")
now[0] = 2
turn.begin_thinking()
assert turn.finish_thinking() == 2
turn.add_event({"type":"plan_timeline","run_id":"r","current":0})
turn.append("text", "正文")
turn.append("text", "结束")
turn.add_event({"type":"plan_timeline","run_id":"r","current":1})
turn.add_event({"type":"tool_start","call_id":"a","status":"running"})
turn.stop_pending_tools("cancelled")
now[0] = 5
msg = {}
turn.project(msg, model="fixture", planned=True, usage={"output_tokens": 2}, timestamp=50)
assert [s["type"] for s in msg["segments"]] == ["thinking","plan_timeline","text","tool_start"]
assert msg["segments"][1]["current"] == 1 and msg["segments"][-1]["status"] == "cancelled"
assert msg["content"] == msg["segments"][2]["content"] == "正文结束"
assert (msg["thinking_elapsed_seconds"], msg["elapsed_seconds"]) == (2, 5)
assert finalize_transcript_segments(msg["segments"])[0]["activeThinking"] is False
`;
  const result = spawnSync(process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", "-c", code, join(process.cwd(), "resources/viniper-ui")], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
