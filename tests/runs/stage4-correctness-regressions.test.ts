import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createHarnessApplication } from "../../src/platform/bootstrap/create-harness-application";
import { SecretVault } from "../../src/core/ports";

class MemorySecretVault implements SecretVault {
  private readonly store = new Map<string, string>();
  isEncryptionAvailable(): boolean { return true; }
  async setSecret(id: string, value: string): Promise<void> { this.store.set(id, value); }
  async readSecret(id: string): Promise<string | null> { return this.store.get(id) ?? null; }
  async deleteSecret(id: string): Promise<void> { this.store.delete(id); }
  async isConfigured(id: string): Promise<boolean> { return this.store.has(id); }
}

test("interruptedRunPolicy=fail marks crashed runs as failed without replaying provider/tool work", async () => {
  const root = await mkdtemp(join(tmpdir(), "viniper-stage4-crash-"));
  try {
    const first = await createHarnessApplication({
      dataRoot: root,
      workingDirectory: process.cwd(),
      assetsRoot: process.cwd(),
      secretVault: new MemorySecretVault(),
    });
    const session = first.runtime.snapshot().sessions[0];
    const runId = "crashed-bridge-run-1";
    const now = Date.now();
    await first.storage.saveSnapshot({
      schemaVersion: 3,
      productVersion: "3.0.1",
      activeSessionId: session.id,
      sessions: [{ ...session, status: "running", activeRunId: runId, activeRunIds: [runId] }],
    });
    await first.storage.appendEvent({
      id: "crashed-run-started",
      sessionId: session.id,
      type: "run.started",
      timestamp: now,
      payload: { runId, origin: { kind: "user" }, inputText: "请修改重要文件" },
    });
    await first.storage.appendEvent({
      id: "crashed-user-msg",
      sessionId: session.id,
      type: "message.user",
      timestamp: now + 1,
      payload: {
        runId,
        origin: { kind: "user" },
        message: { id: "m1", role: "user", text: "请修改重要文件", createdAt: now + 1, status: "completed" },
      },
    });
    await first.application.dispose();

    const resumed = await createHarnessApplication({
      dataRoot: root,
      workingDirectory: process.cwd(),
      assetsRoot: process.cwd(),
      secretVault: new MemorySecretVault(),
      interruptedRunPolicy: "fail",
    });
    try {
      await new Promise((r) => setTimeout(r, 50));
      const runs = resumed.runtime.listRuns(session.id);
      const target = runs.find((r) => r.runId === runId);
      assert.ok(target);
      assert.equal(target.status, "failed");
      const events = resumed.runtime.getSession(session.id)!.events;
      assert.equal(events.some((e) => e.type === "run.replaying"), false, "must never replay automatically");
      assert.ok(events.some((e) => e.type === "run.failed" && (e.payload as any).reason === "interrupted_by_restart"));
      assert.equal(resumed.runtime.getSession(session.id)!.activeRunId, undefined);
    } finally {
      await resumed.runtime.flushPersistence();
      await resumed.application.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persistChain recovers after a transient persistence failure instead of bricking later events", async () => {
  const root = await mkdtemp(join(tmpdir(), "viniper-stage4-persist-"));
  try {
    const bundle = await createHarnessApplication({
      dataRoot: root,
      workingDirectory: process.cwd(),
      assetsRoot: process.cwd(),
      secretVault: new MemorySecretVault(),
    });
    try {
      const session = bundle.runtime.snapshot().sessions[0];
      const origCommit = bundle.storage.commitEvent.bind(bundle.storage);
      let failOnce = true;
      bundle.storage.commitEvent = async (event, snapshot) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("simulated disk transient error");
        }
        return origCommit(event, snapshot);
      };
      await assert.rejects(() => bundle.runtime.renameSession(session.id, "第一次改名"), /simulated disk transient error/);
      const ok = await bundle.runtime.renameSession(session.id, "恢复后改名");
      assert.equal(ok, true);
      assert.equal(bundle.runtime.getSession(session.id)?.title, "恢复后改名");
    } finally {
      await bundle.application.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corrupted sessions.json is backed up and never overwritten with empty state on startup", async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, {recursive:true});
  const root = await mkdtemp(join(residue, "viniper-stage4-sessions-"));
  try {
    const sessionsPath = join(root, "sessions.json");
    const brokenPayload = '{"s1": {"name": "未写完的数学讨论';
    await writeFile(sessionsPath, brokenPayload, "utf8");

    const check = (mode: string) => spawnSync("python3", ["-I", "-B", "tests/fixtures/session-snapshot-check.py", root, mode], { encoding: "utf8", timeout: 15000 });
    const py = check("corrupt");
    assert.equal(py.status, 0, py.stderr || py.stdout);
    const preserved = await readFile(sessionsPath, "utf8");
    assert.equal(preserved, brokenPayload, "corrupted original must not be wiped to {}");
    const files = await readdir(root);
    assert.ok(files.some((f) => f.startsWith("sessions.corrupt-") && f.endsWith(".json")), "corrupt backup created");

    // Also verify recovery from .json.bak when available
    const validBackup = JSON.stringify({ s1: { name: "从备份恢复的会话", mode: "viniper", messages: [] } });
    await writeFile(join(root, "sessions.json.bak"), validBackup, "utf8");
    const pyRecover = check("recover");
    assert.equal(pyRecover.status, 0, pyRecover.stderr || pyRecover.stdout);
    assert.match(pyRecover.stdout, /RECOVERED_OK/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const [mode, title] of [
  ["two-store-removal", "desktop deletion preserves its owner on refusal and recovers by exact ID on cold restart"],
  ["retained-goal", "removing a conversation preserves only the files of surviving goals until their final removal"],
  ["instruction-edits", "desktop rule edits preserve intervening file changes and acknowledge identical retries"],
  ["model-service-edits", "model service catalog edits commute appends, surface conflicts, and survive settings writes"],
  ["legacy-goals", "the durable goal catalogue owns startup and a failed legacy import stays recoverable"],
  ["legacy-history", "retired Harness sessions publish together only after a durable catalogue write"],
  ["formal-root", "the child host uses the formal profile explicitly selected by its desktop owner"],
  ["profile-root", "the standalone desktop host opens its real Harness inside the selected application profile"],
  ["debounce", "a dispatched native session debounce cannot overwrite a newer save"],
  ["asgi-recovery", "ASGI startup recovers interrupted output from a single catalogue hydration"],
  ["lifespan", "host shutdown always closes producers and flushes the final session snapshot"],
]) {
  test(title, async () => {
    const residue = join(process.cwd(), "codex", "运行残留");
    await mkdir(residue, { recursive: true });
    const root = await mkdtemp(join(residue, `session-${mode}-`));
    try {
      const result = spawnSync("python3", ["-I", "-B", "tests/fixtures/session-snapshot-check.py", root, mode], { encoding: "utf8", timeout: 15000 });
      assert.equal(result.status, 0, result.stderr || result.stdout);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
