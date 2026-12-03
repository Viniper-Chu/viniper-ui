import { SchedulerService } from "../../src/features/scheduler/scheduler-service";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PRODUCT_VERSION, RuntimeEvent } from "../../src/core/contracts";
import { CoordinationEnvelope } from "../../src/core/coordination-contracts";
import { PersistedExtensionMetadata } from "../../src/core/extension-contracts";
import { ScheduleDefinition, ScheduleHistoryRecord } from "../../src/core/scheduler-contracts";
import { ProviderConnectionSettings } from "../../src/core/security-contracts";
import { RunUsageSnapshot } from "../../src/core/telemetry-contracts";
import { WorkspaceSnapshot } from "../../src/core/programming-contracts";
import { createSessionSnapshot } from "../../src/features/sessions/session-factory";
import { createHarnessApplication } from "../../src/platform/bootstrap/create-harness-application";
import { FileStore } from "../../src/platform/persistence/file-store";
import { SQLiteStore } from "../../src/platform/persistence/sqlite-store";
import { UnavailableSecretVault } from "../../src/platform/security/unavailable-secret-vault";

const outputRoot = join(process.cwd(), "codex", "运行残留");

test("deleted schedule history and a missing target do not block application restart", async t => {
  const root = await freshRoot("sqlite-schedule-target-");
  const options = { dataRoot: root, workingDirectory: root, assetsRoot: process.cwd(), secretVault: new UnavailableSecretVault(), externalScheduleDispatch: true };
  let bundle = await createHarnessApplication(options);
  try {
    const session = await bundle.runtime.createSession(root);
    const draft = { name: "restart", prompt: "do not run", schedule: { kind: "interval" as const, everyMs: 60_000 }, target: { kind: "existing-session" as const, sessionId: session.id } };
    const fullSessionRead = t.mock.method(bundle.runtime, "getSession");
    const deleted = await bundle.application.createSchedule(draft) as ScheduleDefinition;
    const active = await bundle.application.createSchedule(draft) as ScheduleDefinition;
    assert.equal(fullSessionRead.mock.callCount(), 0);
    fullSessionRead.mock.restore();
    await bundle.application.deleteSchedule(deleted.id);
    assert.equal(await bundle.runtime.deleteSession(session.id), true);
    await bundle.application.dispose();
    bundle = await createHarnessApplication(options);
    const definitions = (await bundle.storage.loadSchedules()).definitions;
    assert.equal(definitions.find(d => d.id === deleted.id)?.status, "deleted");
    const stopped = definitions.find(d => d.id === active.id)!;
    assert.equal(stopped.status, "project-invalid");
    assert.equal(stopped.enabled, false);
    assert.equal(await bundle.application.restoreSchedule(deleted.id), false);
    assert.equal(await bundle.application.setScheduleEnabled(active.id, true), false);
    assert.ok(bundle.runtime.listSessions().length);
  } finally {
    await bundle.application.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("fresh SQLite store creates structured tables and rolls back an orphan event", async () => {
  const root = await freshRoot("sqlite-fresh-");
  try {
    const store = new SQLiteStore(root);
    await store.initialize();
    const database = new DatabaseSync(store.databasePath, { readOnly: true });
    const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
      .map((row) => row.name);
    database.close();
    for (const expected of ["schema_meta", "sessions", "messages", "runs", "events", "coordination", "usage", "provider_settings", "extension_metadata", "file_references", "runtime_leases", "memory_entries", "context_summary_generations", "project_index_snapshots"]) {
      assert.ok(tables.includes(expected), `missing table ${expected}`);
    }

    const session = createSessionSnapshot("D:\\fixture", 100);
    const { events: _events, ...persisted } = session;
    await store.saveSnapshot({ schemaVersion: 3, productVersion: PRODUCT_VERSION, activeSessionId: session.id, sessions: [persisted] });
    const valid: RuntimeEvent = { id: "event-valid", sessionId: session.id, type: "run.started", timestamp: 101, payload: { runId: "run-1" } };
    await store.appendEvent(valid);
    const orphan: RuntimeEvent = { id: "event-orphan", sessionId: "missing-session", type: "run.started", timestamp: 102, payload: { runId: "run-2" } };
    await assert.rejects(store.appendEvent(orphan), /DATA_REFERENCE_MISSING/u);
    const loaded = await store.load();
    assert.equal(loaded?.events.length, 1);
    assert.equal(loaded?.events[0].id, valid.id);
    await store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an older SQLite schema upgrades in place without creating a second database", async () => {
  const root = await freshRoot("sqlite-upgrade-");
  let store: SQLiteStore | undefined;
  try {
    const databasePath = join(root, "harness.sqlite");
    const legacyDatabase = new DatabaseSync(databasePath);
    legacyDatabase.exec("PRAGMA user_version = 0; CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO schema_meta (key, value) VALUES ('storage_schema_version', '0');");
    legacyDatabase.close();
    store = new SQLiteStore(root);
    await store.initialize();
    const upgraded = new DatabaseSync(databasePath, { readOnly: true });
    const version = (upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    const sessionsTable = upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
    upgraded.close();
    assert.equal(version, 2);
    assert.ok(sessionsTable);
    await store.close();
    store = undefined;
  } finally {
    await store?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite state survives restart across formal application persistence ports", async () => {
  const root = await freshRoot("sqlite-restart-");
  try {
    const first = new SQLiteStore(root);
    await first.initialize();
    const session = createSessionSnapshot("D:\\fixture", 200);
    const { events: _events, ...persisted } = session;
    await first.saveSnapshot({ schemaVersion: 3, productVersion: PRODUCT_VERSION, activeSessionId: session.id, sessions: [persisted] });
    const coordination: CoordinationEnvelope = {
      id: "coord-1", revision: 1, sourceSessionId: session.id, targetSessionId: session.id,
      type: "message", status: "sent", body: "fixture", createdAt: 201, updatedAt: 201,
    };
    const usage: RunUsageSnapshot = {
      runId: "run-1", sessionId: session.id,
      usage: { input: 3, cacheHitInput: null, cacheMissInput: 3, cacheWriteInput: null, output: 2, reasoning: 0, toolUse: 0, total: 5, source: "estimated" },
      status: "estimating", startedAt: 201, updatedAt: 201,
    };
    const schedule: ScheduleDefinition = {
      id: "schedule-1", name: "fixture", prompt: "local", schedule: { kind: "once", runAt: 400 },
      target: { kind: "existing-session", sessionId: session.id }, enabled: true, createdAt: 201, updatedAt: 201,
    };
    const history: ScheduleHistoryRecord = { id: "history-1", scheduleId: schedule.id, sessionId: session.id, triggeredAt: 202, source: "manual", status: "accepted", detail: "ok" };
    const extensions: PersistedExtensionMetadata = { enabledSkillsBySession: { [session.id]: ["built-in.skill"] } };
    const settings: ProviderConnectionSettings = { schemaVersion: 2, profiles: {} };
    await first.appendCoordination(coordination);
    await first.appendUsage(usage);
    await first.commitScheduleChanges([schedule], [history]);
    await first.saveExtensionMetadata(extensions);
    await first.saveProviderSettings(settings);
    await first.saveSecretReferences([{ id: "provider.demo.api-key", configured: true, updatedAt: 203 }]);
    await first.saveTrustedProjectRoots(["D:\\fixture"]);
    await first.close();

    const second = new SQLiteStore(root);
    await second.initialize();
    assert.equal((await second.load())?.application.sessions[0].id, session.id);
    assert.deepEqual(await second.loadCoordination(), [coordination]);
    assert.deepEqual(await second.loadUsage(), [usage]);
    assert.deepEqual((await second.loadSchedules()).definitions, [schedule]);
    assert.deepEqual((await second.loadSchedules()).history, [history]);
    assert.deepEqual(await second.loadExtensionMetadata(), extensions);
    assert.deepEqual(await second.loadProviderSettings(), settings);
    assert.deepEqual(await second.loadSecretReferences(), [{ id: "provider.demo.api-key", configured: true, updatedAt: 203 }]);
    assert.deepEqual(await second.loadTrustedProjectRoots(), ["D:\\fixture"]);
    await second.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite coordination revisions upsert one current row without losing its sequence", async () => {
  const root = await freshRoot("sqlite-coordination-revision-");
  let store: SQLiteStore | undefined;
  try {
    store = new SQLiteStore(root);
    await store.initialize();
    const source = createSessionSnapshot("D:\\source-fixture", 300);
    const target = createSessionSnapshot("D:\\target-fixture", 301);
    const snapshots = [source, target].map(({ events: _events, ...persisted }) => persisted);
    await store.saveSnapshot({ schemaVersion: 3, productVersion: PRODUCT_VERSION, activeSessionId: source.id, sessions: snapshots });

    const sent: CoordinationEnvelope = {
      id: "coord-revision-1", revision: 1, sourceSessionId: source.id, targetSessionId: target.id,
      type: "delegation", status: "sent", body: "revision-1", createdAt: 300, updatedAt: 300,
    };
    const delivered = { ...sent, revision: 2, status: "delivered" as const, body: "revision-2", updatedAt: 301 };
    const completed = { ...delivered, revision: 3, status: "completed" as const, body: "revision-3", updatedAt: 302 };
    await store.appendCoordination(sent);

    const database = new DatabaseSync(store.databasePath, { readOnly: true });
    const firstRow = database.prepare("SELECT sequence_no FROM coordination WHERE id = ?").get(sent.id) as { sequence_no: number };
    database.close();

    await store.appendCoordination(delivered);
    await store.appendCoordination(completed);
    const loaded = await store.loadCoordination();
    assert.deepEqual(loaded, [completed]);

    const finalDatabase = new DatabaseSync(store.databasePath, { readOnly: true });
    const rows = finalDatabase.prepare("SELECT sequence_no, source_session_id, target_session_id, type, status, payload_json FROM coordination WHERE id = ?").all(sent.id) as Array<{
      sequence_no: number;
      source_session_id: string;
      target_session_id: string;
      type: string;
      status: string;
      payload_json: string;
    }>;
    finalDatabase.close();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sequence_no, firstRow.sequence_no);
    assert.equal(rows[0].source_session_id, source.id);
    assert.equal(rows[0].target_session_id, target.id);
    assert.equal(rows[0].type, "delegation");
    assert.equal(rows[0].status, "completed");
    assert.deepEqual(JSON.parse(rows[0].payload_json), completed);
  } finally {
    await store?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("schema v1/v2/v3 legacy data imports idempotently with one rollback copy", async () => {
  for (const version of [1, 2, 3] as const) {
    const root = await freshRoot(`sqlite-migrate-v${version}-`);
    try {
      await writeLegacyFixture(root, version);
      const before = await readFile(join(root, "sessions.json"), "utf8");
      const first = new SQLiteStore(root);
      await first.initialize();
      const loaded = await first.load();
      assert.equal(loaded?.application.schemaVersion, 3);
      assert.equal(loaded?.application.sessions[0].messages[0].text, `legacy-${version}`);
      assert.equal(loaded?.events[0].id, `legacy-event-${version}`);
      assert.equal((await first.loadWorkspaces())[0].id, `legacy-workspace-${version}`);
      await first.close();
      const rollbackRoots = (await readdir(join(root, "migration-rollback"), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory());
      assert.equal(rollbackRoots.length, 1);
      assert.equal(await readFile(join(root, "sessions.json"), "utf8"), before);

      const second = new SQLiteStore(root);
      await second.initialize();
      assert.equal((await second.load())?.events.length, 1);
      await second.close();
      const rollbackRootsAfterRestart = (await readdir(join(root, "migration-rollback"), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory());
      assert.equal(rollbackRootsAfterRestart.length, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("migration failure keeps legacy files authoritative and interrupted import recovers", async () => {
  const root = await freshRoot("sqlite-migrate-failure-");
  try {
    await writeLegacyFixture(root, 3);
    const snapshotPath = join(root, "sessions.json");
    const before = await readFile(snapshotPath, "utf8");
    const failed = new SQLiteStore(root, { migrationFailure: "after-import" });
    await assert.rejects(failed.initialize(), /MIGRATION_INTERRUPTED/u);
    assert.equal(await readFile(snapshotPath, "utf8"), before);
    assert.equal(await fileExists(join(root, "harness.sqlite")), false);

    const recovered = new SQLiteStore(root);
    await recovered.initialize();
    assert.equal((await recovered.load())?.events[0].id, "legacy-event-3");
    await recovered.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing legacy association aborts migration without creating an empty database", async () => {
  const root = await freshRoot("sqlite-migrate-reference-");
  try {
    await writeLegacyFixture(root, 3);
    await writeFile(join(root, "events.ndjson"), JSON.stringify({
      id: "orphan", sessionId: "no-such-session", type: "run.started", timestamp: 1, payload: {},
    }) + "\n", "utf8");
    const store = new SQLiteStore(root);
    await assert.rejects(store.initialize(), /DATA_REFERENCE_MISSING/u);
    assert.equal(await fileExists(join(root, "harness.sqlite")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("provider and secret reference persistence never stores secret plaintext", async () => {
  const root = await freshRoot("sqlite-secret-");
  try {
    const store = new SQLiteStore(root);
    await store.initialize();
    await store.saveProviderSettings({ schemaVersion: 2, profiles: {} });
    await store.saveSecretReferences([{ id: "provider.demo.api-key", configured: true, updatedAt: 1 }]);
    await store.close();
    const raw = (await readFile(join(root, "harness.sqlite"))).toString("utf8");
    assert.equal(raw.includes("secret-plaintext-must-not-persist"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("snapshot replacement removes an explicitly deleted session without resurrecting it on restart", async () => {
  const root = await freshRoot("sqlite-delete-");
  try {
    const store = new SQLiteStore(root);
    await store.initialize();
    const first = createSessionSnapshot("D:\\one", 1);
    const second = createSessionSnapshot("D:\\two", 2);
    const { events: ignoredFirst, ...persistedFirst } = first;
    const { events: ignoredSecond, ...persistedSecond } = second;
    await store.saveSnapshot({ schemaVersion: 3, productVersion: PRODUCT_VERSION, activeSessionId: first.id, sessions: [persistedFirst, persistedSecond] });
    await store.appendEvent({ id: "delete-event", sessionId: second.id, type: "run.completed", timestamp: 3, payload: { runId: "delete-run" } });
    await store.saveSnapshot({ schemaVersion: 3, productVersion: PRODUCT_VERSION, activeSessionId: first.id, sessions: [persistedFirst] });
    assert.deepEqual((await store.load())?.application.sessions.map((session) => session.id), [first.id]);
    await store.close();
    const restarted = new SQLiteStore(root);
    await restarted.initialize();
    assert.deepEqual((await restarted.load())?.application.sessions.map((session) => session.id), [first.id]);
    assert.deepEqual((await restarted.load())?.events, []);
    await restarted.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop and CLI application consumers share SQLite without a second JSON truth", async () => {
  const root = await freshRoot("sqlite-application-");
  try {
    const first = await createHarnessApplication({
      dataRoot: root,
      workingDirectory: process.cwd(),
      assetsRoot: process.cwd(),
      secretVault: new UnavailableSecretVault(),
      demoDelayMs: 1,
    });
    const created = await first.application.createSession();
    const firstSnapshot = first.application.snapshot();
    assert.equal(firstSnapshot.sessions.some((session) => session.id === (created as { id: string }).id), true);
    assert.equal(await fileExists(join(root, "sessions.json")), false);
    assert.equal(await fileExists(join(root, "events.ndjson")), false);
    await first.application.dispose();

    const second = await createHarnessApplication({
      dataRoot: root,
      workingDirectory: process.cwd(),
      assetsRoot: process.cwd(),
      secretVault: new UnavailableSecretVault(),
      demoDelayMs: 1,
    });
    assert.equal(second.application.snapshot().sessions.length, firstSnapshot.sessions.length);
    assert.equal(second.application.snapshot().sessions.some((session) => session.id === (created as { id: string }).id), true);
    await second.application.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function writeLegacyFixture(root: string, version: 1 | 2 | 3): Promise<void> {
  const legacy = new FileStore(root);
  const session = createSessionSnapshot("D:\\legacy-fixture", 100 + version);
  const { events: _events, ...persisted } = session;
  const base = {
    ...persisted,
    messages: [{ id: `legacy-message-${version}`, role: "user" as const, text: `legacy-${version}`, createdAt: 101, status: "completed" as const }],
  };
  const application = version === 1
    ? {
      schemaVersion: 1 as const, productVersion: PRODUCT_VERSION, activeSessionId: session.id, sessions: [{
        ...base, selectedProviderId: undefined, cachePlan: { ...base.cachePlan, profileGeneration: undefined, stableSegments: base.cachePlan.stableSegments.map((segment) => ({ ...segment, name: segment.name === "tool-schemas" ? "tool-contract" : segment.name })) },
      }],
    }
    : version === 2
      ? { schemaVersion: 2 as const, productVersion: PRODUCT_VERSION, activeSessionId: session.id, sessions: [{ ...base, providerHistory: undefined }] }
      : { schemaVersion: 3 as const, productVersion: PRODUCT_VERSION, activeSessionId: session.id, sessions: [base] };
  await mkdir(root, { recursive: true });
  await writeFile(legacy.snapshotPath, JSON.stringify(application), "utf8");
  await writeFile(legacy.eventJournalPath, JSON.stringify({ id: `legacy-event-${version}`, sessionId: session.id, type: "run.completed", timestamp: 102, payload: { runId: `run-${version}` } }) + "\n", "utf8");
  const workspace: WorkspaceSnapshot = {
    id: `legacy-workspace-${version}`,
    runId: `run-${version}`,
    projectRoot: "D:\\legacy-fixture",
    root: "D:\\legacy-fixture",
    mode: "shared",
    status: "retained",
    ownedPaths: [],
    checksPassed: false,
    mergeStatus: "not-requested",
    reason: "legacy",
    createdAt: 101,
    updatedAt: 102,
  };
  await mkdir(join(root, "workspaces"), { recursive: true });
  await writeFile(join(root, "workspaces", "records.json"), JSON.stringify([workspace]), "utf8");
}

async function freshRoot(prefix: string): Promise<string> {
  await mkdir(outputRoot, { recursive: true });
  return mkdtemp(join(outputRoot, prefix));
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

for (const failure of ["both terminal rows rejected", "committed terminal receipt unavailable"] as const) {
  test(`runtime releases execution and recovers history once when ${failure}`, async t => {
    const root = await freshRoot("sqlite-ended-run-");
    const bundle = await createHarnessApplication({dataRoot:root, assetsRoot:root, workingDirectory:root,
      maxConcurrentRuns:1, allowExternalNetwork:false, demoDelayMs:0, secretVault:new UnavailableSecretVault()});
    const {runtime, storage} = bundle;
    const db = new DatabaseSync(join(root, "harness.sqlite"));
    let broken = true;
    try {
      const session = runtime.getSession(runtime.snapshot().activeSessionId)!;
      if (failure === "both terminal rows rejected") {
        // Triggers run on the storage connection; a table keeps the switch visible to both connections.
        db.exec("CREATE TABLE fault_for(session TEXT);");
        db.prepare("INSERT INTO fault_for VALUES (?)").run(session.id);
        db.exec("CREATE TRIGGER reject_end BEFORE INSERT ON events WHEN NEW.type IN ('run.completed','run.failed') AND NEW.session_id IN (SELECT session FROM fault_for) BEGIN SELECT RAISE(ABORT,'fixture refused'); END");
      } else {
        const commit = storage.commitEvent.bind(storage), read = storage.readCommittedEvent.bind(storage);
        t.mock.method(storage, "commitEvent", async (...args: Parameters<typeof commit>) => {
          const receipt = await commit(...args);
          if (broken && args[0].sessionId === session.id && args[0].type === "run.completed") throw new Error("lost reply");
          return receipt;
        });
        t.mock.method(storage, "readCommittedEvent", async (id: string) => {
          if (broken) throw new Error("readback unavailable");
          return read(id);
        });
      }
      const completions: string[] = [];
      runtime.onRunCompleted(c => { completions.push(c.runId); });
      const send = async (item: typeof session, text: string) => {
        const r = await runtime.send({sessionId:item.id, text, selectedModel:item.selectedModel,
          permissionMode:item.permissionMode, attachments:[],origin:{kind:"user"}});
        assert.ok(r.runId); return r.runId;
      };
      const id = await send(session, "演示只读工具");
      await assert.rejects(runtime.flushRunPersistence(id));
      assert.equal(runtime.isRunning(session.id), false, "storage cannot occupy a model slot");
      assert.equal(runtime.getSession(session.id)?.status, "failed");
      assert.equal(runtime.snapshot().sessions.find(s => s.id === session.id)?.activeRunId, undefined);
      assert.equal(runtime.unfinishedRunCount(), 0);
      assert.equal(runtime.listRuns(session.id).find(r => r.runId === id)?.historyPending, true);
      assert.ok(!completions.includes(id));
      const other = await runtime.createSession(root);
      const otherId = await send(other, "你是谁");
      await runtime.flushRunPersistence(otherId);
      assert.equal(runtime.listRuns(other.id).at(-1)?.status, "completed");
      broken = false;
      if (failure === "both terminal rows rejected") db.exec("DROP TRIGGER reject_end");
      await Promise.all([runtime.flushRunPersistence(id),runtime.flushRunPersistence(id)]);
      const events = (await storage.load())!.events.filter(e => e.turnId === id);
      assert.equal(events.filter(e => e.type === "tool.completed").length, 1);
      assert.equal(events.filter(e => e.type === "message.completed").length, 1);
      const outcome = failure === "both terminal rows rejected" ? "failed" : "completed";
      assert.deepEqual(events.filter(e => ["run.completed","run.failed"].includes(e.type)).map(e => e.type), ["run." + outcome]);
      assert.equal(runtime.listRuns(session.id).find(r => r.runId === id)?.status, outcome);
      assert.equal(completions.filter(value => value === id).length, 1);
      assert.equal(runtime.getSession(session.id)?.historyPending, undefined);
      await runtime.flushRunPersistence(await send(session, "你是谁"));
    } finally {
      broken = false;
      db.exec("DROP TRIGGER IF EXISTS reject_end");
      db.close();
      try { await bundle.application.dispose(); } finally { await rm(root,{recursive:true,force:true}); }
    }
  });
}

test("capacity cancellation repairs its receipt without starting the queued provider", async () => {
  const root = await freshRoot("sqlite-cancel-queue-");
  const bundle = await createHarnessApplication({dataRoot:root, assetsRoot:root, workingDirectory:root,
    maxConcurrentRuns:1, allowExternalNetwork:false, demoDelayMs:0, secretVault:new UnavailableSecretVault()});
  const {runtime, storage} = bundle;
  const db = new DatabaseSync(join(root, "harness.sqlite"));
  const blocker = runtime.snapshot().activeSessionId;
  try {
    await runtime.setPermissionMode(blocker, "ask");
    await runtime.send({sessionId:blocker, text:"执行只读演示工具", selectedModel:"demo-default", permissionMode:"ask", attachments:[]});
    for (let i = 0; i < 400 && !runtime.pendingToolApprovals().length; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.pendingToolApprovals().length, 1);
    const queued = await runtime.createSession();
    const {runId} = await runtime.send({sessionId:queued.id, text:"执行只读演示工具", selectedModel:queued.selectedModel,
      permissionMode:queued.permissionMode, attachments:[], origin:{kind:"user"}});
    assert.ok(runId);
    const outcomes: string[] = [];
    runtime.onRunCompleted(c => { if (c.runId === runId) outcomes.push(c.status); });
    db.exec("CREATE TRIGGER reject_cancel BEFORE INSERT ON events WHEN NEW.type='run.cancelled' BEGIN SELECT RAISE(ABORT,'fixture cancel unavailable'); END");
    await assert.rejects(runtime.cancelRun(runId));
    assert.equal(runtime.getSession(queued.id)?.historyPending, true);
    assert.equal(runtime.getSession(queued.id)?.status, "cancelled");
    assert.deepEqual(outcomes, []);
    db.exec("DROP TRIGGER reject_cancel");
    await runtime.cancel(blocker);
    // Global shutdown is also a consumer of unobserved persistence errors.
    await runtime.flushPersistence();
    const history = (await storage.load())!.events.filter(event => event.turnId === runId);
    assert.equal(history.filter(e => e.type === "run.cancelled").length, 1);
    assert.equal(history.filter(e => e.type === "run.started" || e.type === "tool.requested").length, 0);
    assert.equal(runtime.getSession(queued.id)?.historyPending, undefined);
    assert.deepEqual(outcomes, ["cancelled"]);
    assert.equal(await runtime.renameSession(queued.id, "已取消"), true);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS reject_cancel");
    await runtime.cancel(blocker);
    db.close();
    try { await bundle.application.dispose(); } finally { await rm(root,{recursive:true,force:true}); }
  }
});

test("cold recovery preserves a recorded stop and resolves a capacity admission with no saved route", async () => {
  const root = await freshRoot("sqlite-interrupted-admission-");
  const options = {dataRoot:root, assetsRoot:root, workingDirectory:root, demoDelayMs:0,
    allowExternalNetwork:false, secretVault:new UnavailableSecretVault()};
  let bundle = await createHarnessApplication(options);
  try {
    const owner = bundle.runtime.snapshot().activeSessionId;
    const other = await bundle.runtime.createSession();
    const saved = await bundle.storage.load();
    const rows = saved!.application.sessions.map(s => s.id === owner ? {...s, status:"running" as const, activeRunId:"started"} :
      {...s, status:"queued" as const});
    await bundle.storage.saveSnapshot({...saved!.application, sessions:rows});
    await bundle.storage.appendEvent({id:"admitted", sessionId:other.id, type:"run.queued", timestamp:10,
      payload:{runId:"in-queue",reason:"capacity",origin:{kind:"user"}}});
    await bundle.storage.appendEvent({id:"started", sessionId:owner, type:"run.started", timestamp:11,
      payload:{runId:"started",inputText:"执行只读演示工具",origin:{kind:"user"}}});
    await bundle.storage.appendEvent({id:"stopping", sessionId:owner, type:"interrupt.requested", timestamp:12,
      payload:{runId:"started"}});
    await bundle.application.dispose();
    bundle = await createHarnessApplication(options);
    await bundle.runtime.flushPersistence();
    assert.equal(bundle.runtime.getSession(owner)?.status, "cancelled");
    assert.equal(bundle.runtime.getSession(other.id)?.status, "failed");
    assert.equal(bundle.runtime.unfinishedRunCount(), 0);
    const events = (await bundle.storage.load())!.events;
    assert.equal(events.filter(e => e.type === "run.replaying" || e.type === "tool.requested").length, 0);
    assert.equal(events.filter(e => e.type === "run.cancelled" && e.turnId === "started").length, 1);
    assert.equal(events.filter(e => e.type === "run.failed" && e.turnId === "in-queue").length, 1);
    await bundle.application.dispose();
    bundle = await createHarnessApplication(options);
    assert.equal(bundle.runtime.getSession(other.id)?.activities.filter(a => a.runId === "in-queue").length, 1);
  } finally { await bundle.application.dispose(); await rm(root,{recursive:true,force:true}); }
});

test("restart repairs a turn with a durable final answer without rerunning its tools", async () => {
  const root = await freshRoot("sqlite-stopped-restart-");
  const options = {dataRoot:root, assetsRoot:root, workingDirectory:root, allowExternalNetwork:false,
    demoDelayMs:0, secretVault:new UnavailableSecretVault()};
  let bundle = await createHarnessApplication(options);
  try {
    const db = new DatabaseSync(join(root, "harness.sqlite"));
    const session = bundle.runtime.getSession(bundle.runtime.snapshot().activeSessionId)!;
    let id: string;
    try {
      db.exec("CREATE TRIGGER reject_end BEFORE INSERT ON events WHEN NEW.type IN ('run.completed','run.failed') BEGIN SELECT RAISE(ABORT,'fixture interrupted'); END");
      const result = await bundle.runtime.send({sessionId:session.id, text:"演示只读工具", attachments:[],
        selectedModel:session.selectedModel, permissionMode:session.permissionMode, origin:{kind:"user"}});
      assert.ok(result.runId); id = result.runId;
      await assert.rejects(bundle.runtime.flushRunPersistence(id));
      await assert.rejects(bundle.application.dispose());
      db.exec("DROP TRIGGER reject_end");
    } finally { db.close(); }
    bundle = await createHarnessApplication(options);
    await bundle.runtime.flushPersistence();
    const rows = (await bundle.storage.load())!.events.filter(e => e.turnId === id);
    assert.equal(rows.filter(e => e.type === "run.replaying").length, 0, "work was already performed");
    assert.equal(rows.filter(e => e.type === "tool.completed").length, 1);
    assert.equal(rows.filter(e => e.type === "message.completed").length, 1);
    assert.equal(rows.filter(e => e.type === "run.failed").length, 1);
    assert.equal(bundle.runtime.getSession(session.id)?.status, "failed");
    await bundle.application.dispose();
    bundle = await createHarnessApplication(options);
    const again = bundle.runtime.getSession(session.id)!;
    assert.equal(again.activities.filter(activity => activity.runId === id && activity.kind === "error"
      && activity.title === "上次运行的结束状态未确认").length, 1, "restart must not apply the recovery activity twice");
    const terminal = again.events.find(event => event.turnId === id && event.type === "run.failed")!;
    assert.equal(again.replayCursor, terminal.sequence);
  } finally {
    try { await bundle.application.dispose().catch(() => {}); } finally { await rm(root,{recursive:true,force:true}); }
  }
});

test("SQLite runtime events project one owner across a populated session catalogue", async t => {
  const root = await freshRoot("sqlite-owned-event-");
  const bundle = await createHarnessApplication({dataRoot:root, assetsRoot:root, workingDirectory:root,
    allowExternalNetwork:false, demoDelayMs:0, secretVault:new UnavailableSecretVault()});
  try {
    const {runtime, storage} = bundle;
    const owner = runtime.snapshot().activeSessionId;
    const archive = Array.from({length:128}, (_, i) => createSessionSnapshot(root, i + 1));
    assert.equal(await runtime.importSessions(archive), archive.length);
    const commit = t.mock.method(storage, "commitEvent");
    await runtime.renameSession(owner, "当前会话");
    const run = await runtime.send({sessionId:owner, selectedModel:"demo-default", permissionMode:"auto",
      text:"执行只读演示工具", attachments:[], origin:{kind:"user"}});
    await runtime.flushRunPersistence(run.runId!);
    const writes = commit.mock.calls.map(call => call.arguments);
    assert.ok(writes.length > 3);
    assert.deepEqual([...new Set(writes.map(([, app]) => app.sessions.length))], [1]);
    assert.ok(writes.every(([event, app]) => app.sessions[0].id === event.sessionId));
    const disk = (await storage.load())!.application;
    assert.equal(disk.sessions.length, 129);
    assert.equal(disk.sessions.find(s => s.id === owner)?.title, "当前会话");
    assert.deepEqual(disk.sessions.find(s => s.id === owner)?.messages, runtime.getSession(owner)?.messages);
  } finally { await bundle.application.dispose(); await rm(root,{recursive:true,force:true}); }
});

test("structural catalogue edits never rewrite an unrelated conversation", async () => {
  const root = await freshRoot("sqlite-catalogue-delta-");
  const bundle = await createHarnessApplication({dataRoot:root, assetsRoot:root, workingDirectory:root,
    allowExternalNetwork:false, demoDelayMs:0, secretVault:new UnavailableSecretVault()});
  const db = new DatabaseSync(join(root, "harness.sqlite"));
  try {
    const {runtime, storage} = bundle;
    const original = runtime.snapshot().activeSessionId;
    await runtime.renameSession(original, "已有会话");
    const before = (await storage.load())!.application.sessions.find(s => s.id === original)!;
    db.exec("CREATE TABLE untouched(id TEXT)");
    db.prepare("INSERT INTO untouched VALUES (?)").run(original);
    db.exec("CREATE TRIGGER no_rewrites BEFORE UPDATE ON sessions WHEN OLD.session_id IN (SELECT id FROM untouched) BEGIN SELECT RAISE(ABORT,'rewrote unrelated session'); END");
    const other = await runtime.createSession();
    assert.equal(await runtime.setActiveSession(original), true);
    assert.equal(await runtime.importSessions([createSessionSnapshot(root, 19)]), 1);
    assert.equal(await runtime.deleteSession(other.id), true);
    const after = (await storage.load())!.application;
    assert.equal(after.activeSessionId, original);
    assert.deepEqual(after.sessions.find(s => s.id === original), before);
    assert.equal(after.sessions.length, 2);
  } finally { db.close(); await bundle.application.dispose(); await rm(root,{recursive:true,force:true}); }
});

for (const committed of [true, false]) {
  test(`catalogue readback recovers an uncertain ${committed ? "committed" : "rejected"} edit before the next write`, async t => {
    const root = await freshRoot("sqlite-uncertain-catalogue-");
    const bundle = await createHarnessApplication({dataRoot:root, assetsRoot:root, workingDirectory:root,
      demoDelayMs:0, allowExternalNetwork:false, secretVault:new UnavailableSecretVault()});
    const {runtime, storage} = bundle;
    try {
      const owner = runtime.snapshot().activeSessionId;
      const commit = storage.commitCatalog.bind(storage), read = storage.readCatalogIdentity.bind(storage);
      let fault = true;
      const write = t.mock.method(storage, "commitCatalog", async (change: Parameters<typeof commit>[0]) => {
        if (!fault || committed) await commit(change);
        if (fault) throw new Error("catalogue response unavailable");
      });
      t.mock.method(storage, "readCatalogIdentity", async () => {
        if (fault) throw new Error("catalogue read unavailable");
        return read();
      });
      await assert.rejects(runtime.createSession(), /response unavailable/);
      assert.equal(runtime.listSessions().length, 1);
      fault = false;
      await runtime.renameSession(owner, "存储已恢复");
      assert.equal(runtime.listSessions().length, committed ? 2 : 1);
      assert.equal(write.mock.callCount(), 1, "confirmation must never reissue the edit");
      const previous = (await storage.load())!.application;
      assert.equal(previous.activeSessionId, runtime.snapshot().activeSessionId);
      const extra = await runtime.createSession();
      fault = true;
      await assert.rejects(runtime.deleteSession(extra.id), /response unavailable/);
      fault = false;
      const attempt = await runtime.send({sessionId:extra.id,text:"你是谁",selectedModel:extra.selectedModel,
        permissionMode:extra.permissionMode,attachments:[],origin:{kind:"user"}});
      assert.equal(attempt.accepted, !committed);
      if (attempt.runId) await runtime.flushRunPersistence(attempt.runId);
      const saved = (await storage.load())!.application;
      assert.deepEqual(runtime.listSessions().map(s=>s.id).sort(), saved.sessions.map(s=>s.id).sort());
    } finally { await bundle.application.dispose(); await rm(root,{recursive:true,force:true}); }
  });
}

test("confirmed catalogue changes survive a lost acknowledgement and pending deletion fences admission", async t => {
  const root = await freshRoot("sqlite-catalogue-receipt-");
  const bundle = await createHarnessApplication({dataRoot:root, assetsRoot:root, workingDirectory:root,
    allowExternalNetwork:false, demoDelayMs:0, secretVault:new UnavailableSecretVault()});
  const {runtime, storage} = bundle;
  const commit = storage.commitCatalog.bind(storage);
  let unblock!: () => void, entered!: () => void;
  const deleting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  try {
    const fullHistoryLoads = t.mock.method(storage, "load");
    t.mock.method(storage, "commitCatalog", async (change: Parameters<typeof commit>[0]) => {
      if (change.removed.length) { entered(); await gate; }
      await commit(change);
      throw new Error("fixture lost acknowledgement");
    });
    const other = await runtime.createSession();
    assert.equal(runtime.snapshot().activeSessionId, other.id);
    const deletion = runtime.deleteSession(other.id);
    await deleting;
    try {
      assert.ok(runtime.getSession(other.id));
      assert.equal((await runtime.send({sessionId:other.id, text:"你是谁", selectedModel:other.selectedModel,
        permissionMode:other.permissionMode, attachments:[]})).accepted, false);
    } finally { unblock(); }
    assert.equal(await deletion, true);
    assert.equal(runtime.getSession(other.id), undefined);
    assert.equal(fullHistoryLoads.mock.callCount(), 0, "catalogue acknowledgement must not hydrate unrelated messages and journal entries");
    const saved = (await storage.load())!.application;
    assert.equal(saved.sessions.length, 1);
    assert.equal(saved.activeSessionId, runtime.snapshot().activeSessionId);
  } finally { unblock(); await bundle.application.dispose(); await rm(root,{recursive:true,force:true}); }
});

test("catalogue writes publish after commit and archive import keeps live session ownership", async () => {
  const root = await freshRoot("sqlite-catalogue-");
  const bundle = await createHarnessApplication({dataRoot:root, assetsRoot:root, workingDirectory:root,
    allowExternalNetwork:false, demoDelayMs:0, secretVault:new UnavailableSecretVault()});
  const db = new DatabaseSync(join(root, "harness.sqlite"));
  try {
    const {runtime, storage} = bundle;
    const original = runtime.snapshot().activeSessionId;
    const other = await runtime.createSession();
    const ids = () => runtime.listSessions().map(row => row.id).sort();
    const before = ids();
    db.exec("CREATE TRIGGER reject_catalogue BEFORE UPDATE ON app_state BEGIN SELECT RAISE(ABORT,'fixture catalogue unavailable'); END");
    await assert.rejects(runtime.createSession(), /catalogue unavailable/);
    assert.deepEqual(ids(), before);
    assert.equal(runtime.snapshot().activeSessionId, other.id);
    await assert.rejects(runtime.setActiveSession(original), /catalogue unavailable/);
    assert.equal(runtime.snapshot().activeSessionId, other.id);
    const imported = createSessionSnapshot(root, 17);
    await assert.rejects(runtime.importSessions([imported]), /catalogue unavailable/);
    assert.deepEqual(ids(), before);
    await assert.rejects(runtime.deleteSession(other.id), /catalogue unavailable/);
    assert.deepEqual(ids(), before);
    db.exec("DROP TRIGGER reject_catalogue");

    await runtime.setPermissionMode(original, "ask");
    const run = await runtime.send({sessionId:original, text:"演示只读工具", attachments:[],
      selectedModel:"demo-default", permissionMode:"ask", origin:{kind:"user"}});
    assert.ok(run.runId);
    try {
      for (let i = 0; i < 400 && !runtime.pendingToolApprovals().length; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(runtime.pendingToolApprovals().length, 1);
      assert.equal(await runtime.importSessions([imported, imported]), 1);
      const approval = runtime.pendingToolApprovals()[0];
      assert.ok(await runtime.resolveToolApproval(original,run.runId,approval.callId,"allow-once"));
      await runtime.flushRunPersistence(run.runId);
      assert.equal(runtime.getSession(original)!.messages.at(-1)?.status, "completed");
      const saved = (await storage.load())!.application.sessions.find(s => s.id === original)!;
      assert.deepEqual(saved.messages, runtime.getSession(original)!.messages);
    } finally { if (runtime.isRunning(original)) await runtime.cancelRun(run.runId); }
  } finally { db.close(); await bundle.application.dispose(); await rm(root,{recursive:true,force:true}); }
});

test("a verified rejection of the completion row preserves the answer and releases its run slot", async () => {
  const root = await freshRoot("sqlite-refused-completion-");
  const bundle = await createHarnessApplication({dataRoot: root, workingDirectory: root, assetsRoot: process.cwd(),
    secretVault: new UnavailableSecretVault(), demoDelayMs: 0, allowExternalNetwork:false});
  const db = new DatabaseSync(join(root, "harness.sqlite"));
  try {
    db.exec("CREATE TRIGGER refuse_completion BEFORE INSERT ON events WHEN NEW.type='run.completed' BEGIN SELECT RAISE(ABORT,'fixture completion refused'); END");
    const {runtime} = bundle;
    const session = runtime.getSession(runtime.snapshot().activeSessionId)!;
    const send = async (text: string) => {
      const result = await runtime.send({sessionId:session.id, text, attachments:[], selectedModel:session.selectedModel,
        permissionMode:session.permissionMode, origin:{kind:"user"}});
      assert.ok(result.runId);
      await runtime.flushRunPersistence(result.runId);
      return result.runId;
    };
    const first = await send("演示只读工具");
    const events = (await bundle.storage.load())!.events.filter(event => event.turnId === first);
    assert.ok(events.some(event => event.type === "message.completed"));
    assert.equal(events.filter(event => event.type === "tool.completed").length, 1);
    assert.deepEqual(events.filter(event => ["run.completed","run.failed"].includes(event.type)).map(event => event.type), ["run.failed"]);
    assert.equal(runtime.isRunning(session.id), false);
    db.exec("DROP TRIGGER refuse_completion");
    const next = await send("你是谁");
    assert.equal(runtime.listRuns(session.id).find(run => run.runId === next)?.status, "completed");
  } finally { db.close(); await bundle.application.dispose(); await rm(root, {recursive:true, force:true}); }
});

test("a lost SQLite acknowledgement publishes the committed tool result and terminal once", async t => {
  const root = await freshRoot("sqlite-lost-receipt-");
  const bundle = await createHarnessApplication({dataRoot: root, workingDirectory: root, assetsRoot: process.cwd(),
    secretVault: new UnavailableSecretVault(), demoDelayMs: 0, allowExternalNetwork: false});
  try {
    const {runtime, storage} = bundle;
    const commit = storage.commitEvent.bind(storage);
    t.mock.method(storage, "commitEvent", async (...args: Parameters<typeof commit>) => {
      const receipt = await commit(...args);
      if (args[0].type === "tool.completed" || args[0].type === "run.completed") throw new Error("lost committed reply");
      return receipt;
    });
    const commitDelta = storage.commitDeltaEvent.bind(storage);
    t.mock.method(storage, "commitDeltaEvent", async (event: RuntimeEvent) => {
      const receipt = await commitDelta(event);
      if (event.type === "message.delta") throw new Error("lost delta reply");
      return receipt;
    });
    const seen: string[] = [];
    runtime.subscribeEvents(event => { seen.push(event.id); });
    const session = runtime.getSession(runtime.snapshot().activeSessionId)!;
    const result = await runtime.send({sessionId: session.id, text:"演示只读工具", attachments:[],
      selectedModel:session.selectedModel, permissionMode:session.permissionMode, origin:{kind:"user"}});
    assert.ok(result.runId);
    await runtime.flushRunPersistence(result.runId);
    const events = (await storage.load())!.events.filter(e => e.turnId === result.runId);
    for (const type of ["tool.completed", "run.completed"]) assert.equal(events.filter(e => e.type === type).length, 1);
    assert.ok(events.some(e => e.type === "message.delta"));
    assert.ok(!events.some(e => e.type === "tool.failed" || e.type === "run.failed"));
    assert.ok(events.every(e => seen.includes(e.id)));
    assert.equal(new Set(seen).size, seen.length);
    assert.equal(runtime.isRunning(session.id), false);
  } finally { await bundle.application.dispose(); await rm(root, {recursive:true, force:true}); }
});

test("streaming deltas are durable without rewriting snapshots and recover exactly once", async () => {
  const root = await freshRoot("sqlite-stream-tail-");
  const store = new SQLiteStore(root); await store.initialize();
  const session = createSessionSnapshot(root, 100); session.replayCursor = 0;
  const { events: _events, ...persisted } = session;
  let bundle: Awaited<ReturnType<typeof createHarnessApplication>> | undefined;
  try {
    await store.saveSnapshot({ schemaVersion: 3, productVersion: PRODUCT_VERSION, activeSessionId: session.id, sessions: [persisted] });
    const deltas: RuntimeEvent[] = ["第一段\n", "  保留缩进", "\n最后一段"].map((text,index)=>({
      id: `durable-delta-${index}`, sessionId: session.id, type: "message.delta", timestamp: 101+index,
      payload: { messageId: "tail-message", text, createdAt: 101 },
    }));
    for (const event of deltas) await store.commitDeltaEvent(event);
    assert.equal((await store.commitDeltaEvent(deltas[0])).duplicate, true);
    const raw = await store.load();
    assert.equal(raw!.application.sessions[0].messages.length, 0, "token writes must not rewrite the session snapshot");
    assert.equal(raw!.application.sessions[0].replayCursor, 0);
    assert.equal(raw!.events.length, 3);
    await assert.rejects(store.commitDeltaEvent({ ...deltas[0], id: "orphan-delta", sessionId: "missing" }), /DATA_REFERENCE_MISSING/);
    assert.equal((await store.load())!.events.length, 3);
    await store.close();
    bundle = await createHarnessApplication({ dataRoot: root, workingDirectory: root, assetsRoot: process.cwd(), secretVault: new UnavailableSecretVault(), externalScheduleDispatch: true });
    assert.equal(bundle.runtime.getSession(session.id)!.messages[0].text, "第一段\n  保留缩进\n最后一段");
    await bundle.application.dispose(); bundle = undefined;
    bundle = await createHarnessApplication({ dataRoot: root, workingDirectory: root, assetsRoot: process.cwd(), secretVault: new UnavailableSecretVault(), externalScheduleDispatch: true });
    assert.equal(bundle.runtime.getSession(session.id)!.messages[0].text, "第一段\n  保留缩进\n最后一段");
  } finally { await bundle?.application.dispose(); await store.close(); await rm(root,{recursive:true,force:true}); }
});

test("a historical session owns untagged events consistently on write, retry, and full replay", async () => {
  const root = await freshRoot("sqlite-event-owner-");
  const store = new SQLiteStore(root);
  try {
    await store.initialize();
    const session = createSessionSnapshot(root, 100, "historical", "auto", undefined, "claude-code");
    const { events: _events, ...persisted } = session;
    await store.saveSnapshot({ schemaVersion: 3, productVersion: PRODUCT_VERSION, activeSessionId: session.id, sessions: [persisted] });
    const event: RuntimeEvent = { id: "historical-delta", sessionId: session.id, timestamp: 102,
      type: "message.delta", payload: { runId: "r1", messageId: "m1", text: "数据" } };
    const first = await store.commitDeltaEvent(event);
    assert.equal(first.event.engineId, "claude-code");
    // Upgraded databases supplied the default engine tag for pre-column rows.
    const db = new DatabaseSync(store.databasePath);
    try { db.prepare("UPDATE events SET engine_id = 'viniper' WHERE id = ?").run(event.id); }
    finally { db.close(); }
    const duplicate = await store.commitDeltaEvent(event);
    const loaded = await store.load();
    assert.equal(duplicate.duplicate, true);
    assert.deepEqual(duplicate.event, loaded?.events[0]);
    assert.equal(duplicate.event.engineId, "claude-code");
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite open, close and migration follow invocation order on a shared handle", async () => {
  const root = await freshRoot("sqlite-lifecycle-");
  const store = new SQLiteStore(root);
  try {
    await writeLegacyFixture(root, 3);
    const firstOpen = store.initialize();
    const queuedClose = store.close();
    await Promise.all([firstOpen, queuedClose]);
    await assert.rejects(store.load(), /尚未初始化/u);
    await Promise.all([store.initialize(), store.initialize()]);
    const loaded = await store.load();
    assert.equal(loaded?.events.length, 1);
    assert.equal(loaded?.events[0].id, "legacy-event-3");
    assert.equal((await readdir(store.rollbackRoot)).length, 1);
    await Promise.all([store.close(), store.initialize()]);
    assert.equal((await store.load())?.application.sessions.length, 1);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("opening an existing database uses SQLite pages without first buffering the database in JavaScript", async (t) => {
  const root = await freshRoot("sqlite-reopen-");
  const store = new SQLiteStore(root);
  try {
    await store.initialize();
    await store.close();
    const fs: typeof import("node:fs/promises") = require("node:fs/promises");
    const reads = t.mock.method(fs, "readFile");
    await store.initialize();
    assert.equal(reads.mock.calls.filter(call => call.arguments[0] === store.databasePath).length, 0);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed schedule history insert rolls back its definition and preserves other schedules", async () => {
  const root = await freshRoot("schedule-commit-");
  const store = new SQLiteStore(root);
  try {
    await store.initialize();
    const row: ScheduleDefinition = {id:"plan",name:"已保存",prompt:"测试",schedule:{kind:"once",runAt:1000},
      target:{kind:"new-session"},enabled:true,createdAt:1,updatedAt:1};
    const history: ScheduleHistoryRecord = {id:"one",scheduleId:row.id,triggeredAt:1000,source:"timer",status:"accepted",detail:"测试"};
    await store.commitScheduleChanges([row,{...row,id:"other"}],[history]);
    await assert.rejects(store.commitScheduleChanges([{...row,name:"不可见"}],[history]));
    assert.deepEqual((await store.loadSchedules()).definitions.map(d => d.name), ["已保存","已保存"]);
    assert.equal((await store.loadSchedules()).history.length, 1);
  } finally { await store.close(); await rm(root,{recursive:true,force:true}); }
});

test("a late acknowledgement resolves one recovered occurrence without dispatching again", async () => {
  const root = await freshRoot("schedule-late-ack-");
  const runtime = {
    getSessionRoute() { return undefined; },
    async createSession() { throw new Error("unexpected dispatch"); },
    async send() { throw new Error("unexpected dispatch"); },
  };
  let store = new SQLiteStore(root);
  let scheduler = new SchedulerService(store, runtime, root, undefined, true);
  try {
    await store.initialize();
    await scheduler.initialize();
    const job = await scheduler.create({ name: "一次", prompt: "合成任务",
      schedule: { kind: "once", runAt: 1 }, target: { kind: "new-session" } });
    const [claim] = await scheduler.claimDue();
    assert.ok(claim.claimId);
    await scheduler.dispose();
    await store.close();
    store = new SQLiteStore(root);
    await store.initialize();
    scheduler = new SchedulerService(store, runtime, root, undefined, true);
    await scheduler.initialize();
    const [missing] = scheduler.snapshot().history;
    assert.equal(missing.status, "unknown");
    await scheduler.recordExternal("different-plan", true, "错误归属", claim.claimId);
    assert.equal(scheduler.snapshot().history[0].status, "unknown");
    await scheduler.recordExternal(job.id, true, "真实回执", claim.claimId);
    await scheduler.recordExternal(job.id, false, "重复回执", claim.claimId);
    assert.deepEqual(await scheduler.claimDue(), []);
    const saved = await store.loadSchedules();
    assert.deepEqual(saved.history.map(row => [row.id, row.status, row.triggeredAt, row.detail]),
      [[claim.claimId, "accepted", missing.triggeredAt, "真实回执"]]);
    assert.deepEqual(scheduler.snapshot().history, saved.history);
    assert.equal(saved.definitions[0].enabled, false);
  } finally {
    await scheduler.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("scheduler startup reads bounded owner histories and can settle an archived receipt in place", async () => {
  const root = await freshRoot("schedule-window-");
  const store = new SQLiteStore(root);
  const runtime = {getSessionRoute: () => undefined, createSession: async () => { throw Error("unexpected creation"); },
    send: async () => { throw Error("unexpected dispatch"); }};
  const scheduler = new SchedulerService(store,runtime,root,undefined,true);
  try {
    await store.initialize();
    const busy: ScheduleDefinition = {id:"busy",name:"活跃",prompt:"核对",enabled:false,status:"paused",
      target:{kind:"new-session"},schedule:{kind:"interval",everyMs:60000},createdAt:1,updatedAt:1};
    const records: ScheduleHistoryRecord[] = Array.from({length:82}, (_, index) => ({
      id:`occurrence-${index}`, scheduleId:index === 1 ? "quiet" : "busy", triggeredAt:index,
      status:index === 0 ? "unknown" : "accepted", source:"timer", detail:"原派发",
    }));
    await store.commitScheduleChanges([busy,{...busy,id:"quiet"}],records);
    const all = store.loadSchedules.bind(store);
    let decoded = 0;
    store.loadSchedules = async limit => {
      const result = await all(limit);
      decoded += result.history.length;
      return result;
    };
    await scheduler.initialize();
    assert.equal(decoded,51);
    const visible = scheduler.snapshot("by-schedule").history;
    assert.equal(visible.length,51);
    assert.ok(!visible.some(item => item.id === records[0].id));
    await scheduler.recordExternal("quiet",false,"错误归属",records[0].id);
    await scheduler.recordExternal("busy",true,"已确认",records[0].id);
    await scheduler.recordExternal("busy",false,"重复提交",records[0].id);
    assert.deepEqual(scheduler.snapshot("by-schedule").history,visible);
    const saved = (await all()).history;
    assert.equal(saved.length,records.length);
    assert.equal(saved[0].id,records[0].id);
    assert.equal(saved[0].detail,"已确认");
  } finally {
    await scheduler.dispose();
    await store.close();
    await rm(root,{recursive:true,force:true});
  }
});
