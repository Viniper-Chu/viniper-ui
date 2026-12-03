import assert from "node:assert/strict";
import { test } from "node:test";
import { FileStore } from "../../src/platform/persistence/file-store";
import { TokenLedger } from "../../src/features/telemetry/token-ledger";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

test("estimated usage is reconciled in place, survives restart, and stays isolated per Agent session", async () => {
  const outputRoot = join(process.cwd(), "codex", "运行残留");
  await mkdir(outputRoot, { recursive: true });
  const root = await mkdtemp(join(outputRoot, "telemetry-test-"));
  try {
    const store = new FileStore(root);
    const ledger = new TokenLedger(store, () => 100);
    await ledger.initialize();
    await ledger.start("run-a", "session-a", "一段输入");
    ledger.updateEstimate("run-a", { input: 8, cacheHitInput: 0, cacheMissInput: 8, cacheWriteInput: 0, output: 3, reasoning: 0, toolUse: 0, total: 11, source: "estimated" });
    await ledger.reconcile("run-a", { input: 10, cacheHitInput: 6, cacheMissInput: 4, cacheWriteInput: 2, output: 5, reasoning: 2, toolUse: 1, total: 15, source: "provider" });
    await ledger.start("run-b", "session-b", "另一段输入");
    await ledger.finishUnreconciled("run-b");

    const snapshot = ledger.snapshot();
    const first = snapshot.sessions.find((session) => session.sessionId === "session-a")!;
    const second = snapshot.sessions.find((session) => session.sessionId === "session-b")!;
    assert.equal(first.latestRun?.status, "reconciled");
    assert.deepEqual(first.cumulative, { input: 10, cacheHitInput: 6, cacheMissInput: 4, cacheWriteInput: 2, output: 5, reasoning: 2, toolUse: 1, total: 15, source: "provider" });
    assert.equal(second.latestRun?.status, "unreconciled");
    assert.notEqual(first.cumulative.total, second.cumulative.total);

    const restored = new TokenLedger(store);
    await restored.initialize();
    assert.equal(restored.snapshot().sessions.find((session) => session.sessionId === "session-a")?.latestRun?.usage.total, 15);
    assert.equal(restored.snapshot().sessions.find((session) => session.sessionId === "session-b")?.latestRun?.status, "unreconciled");
    assert.equal(restored.snapshot().sessions.filter((session) => ["session-a", "session-b"].includes(session.sessionId)).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("usage summaries keep legacy session IDs distinct across engines", async () => {
  const ledger = new TokenLedger({loadUsage: async () => [], appendUsage: async () => {}}, () => 1);
  await ledger.initialize();
  await ledger.start("viniper", "shared-run", "shared-session", "123");
  await ledger.start("claude-code", "shared-run", "shared-session", "123456789");
  await ledger.finishUnreconciled("claude-code", "shared-run");
  const snapshot = ledger.snapshot();
  assert.deepEqual(snapshot.engines.map(engine => engine.sessions.map(session =>
    [session.sessionId, session.latestRun?.status, session.cumulative.input])),
    [[["shared-session", "estimating", 1]], [["shared-session", "unreconciled", 3]]]);
  assert.equal(snapshot.appCumulative.input, 4);
});

test("streaming estimates notify the desktop without materializing all session totals", async t => {
  const ledger = new TokenLedger({loadUsage: async () => [], appendUsage: async () => {}});
  const summaries = t.mock.method(ledger, "snapshot");
  let signals = 0;
  const unsubscribe = ledger.onChange(() => { signals++; });
  await ledger.start("viniper", "r", "s", "示例");
  ledger.estimateOutput("viniper", "r", "输出");
  unsubscribe();
  assert.equal(signals, 3);
  assert.equal(summaries.mock.callCount(), 0);
  assert.equal(ledger.getRun("viniper", "r")?.usage.output, 1);
});

test("recovery checkpoints the latest provider receipt without erasing a newer queued write", async () => {
  const persisted: import("../../src/core/telemetry-contracts").RunUsageSnapshot[] = [];
  let reject = true;
  const ledger = new TokenLedger({ loadUsage: async () => [], appendUsage: async record => {
    if (reject) throw new Error("store temporarily full");
    persisted.push(structuredClone(record));
  }});
  await ledger.start("viniper", "a", "s", "one");
  const measured = { input: 8, output: 3, total: 11, cacheHitInput: 2, cacheMissInput: 6,
    cacheWriteInput: 0, reasoning: 0, toolUse: 0, source: "provider" as const };
  await ledger.reconcile("viniper", "a", measured);
  assert.equal(ledger.getRun("viniper", "a")?.status, "reconciled");
  assert.equal(ledger.snapshot().pendingWrites, 1);
  assert.equal(await ledger.flush(), false);
  reject = false;
  await ledger.start("viniper", "b", "t", "other");
  assert.equal(await ledger.flush(), true);
  assert.equal(ledger.snapshot().pendingWrites, undefined);
  assert.deepEqual(persisted.map(r => [r.runId, r.status]), [["b", "estimating"], ["a", "reconciled"]]);
});

test("a delayed initial checkpoint cannot acknowledge a newer final receipt", async () => {
  let entered!: () => void;
  let release!: () => void;
  const writing = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const states: string[] = [];
  const ledger = new TokenLedger({ loadUsage: async () => [], appendUsage: async record => {
    if (record.status === "estimating") { entered(); await gate; }
    states.push(record.status);
  }});
  const starting = ledger.start("viniper", "a", "s", "one");
  await writing;
  const ending = ledger.finishUnreconciled("viniper", "a");
  release();
  await Promise.all([starting, ending]);
  assert.deepEqual(states, ["estimating", "unreconciled"]);
  assert.equal(ledger.snapshot().pendingWrites, undefined);
});
