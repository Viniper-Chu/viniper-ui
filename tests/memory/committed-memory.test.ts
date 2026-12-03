import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryService } from "../../src/features/memory/memory-service";
import type { MemoryEntry } from "../../src/core/memory-contracts";
import { createHarnessApplication } from "../../src/platform/bootstrap/create-harness-application";
import { UnavailableSecretVault } from "../../src/platform/security/unavailable-secret-vault";

test("a rejected memory edit cannot enter a later model context or be saved by another edit", async () => {
  const base = join(process.cwd(), "codex", "运行残留");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, "memory-commit-"));
  const options = { dataRoot: join(root, "data"), assetsRoot: join(root, "assets"),
    workingDirectory: root, secretVault: new UnavailableSecretVault() };
  let bundle = await createHarnessApplication(options);
  try {
    await bundle.application.createMemory({ scope: "personal", source: "user-explicit", text: "保留初稿" });
    const [entry] = bundle.application.snapshot().memories!.entries;
    const db = new DatabaseSync(bundle.storage.databasePath);
    try {
      db.exec(`CREATE TRIGGER reject_edit BEFORE INSERT ON memory_entries
        WHEN json_extract(NEW.payload_json, '$.text') = '未保存的改动'
        BEGIN SELECT RAISE(ABORT, 'fixture rejected edit'); END`);
      await assert.rejects(bundle.application.updateMemory(entry.id, "未保存的改动"), /fixture rejected edit/);
      assert.equal(bundle.application.snapshot().memories!.entries.find(m => m.id === entry.id)?.text, "保留初稿");
    } finally { db.close(); }
    assert.deepEqual(bundle.memoryService.selectForInjection({}).map(m => m.text), ["保留初稿"]);
    await bundle.application.createMemory({ scope: "personal", source: "user-explicit", text: "另一条" });
    await bundle.application.dispose();
    bundle = await createHarnessApplication(options);
    assert.deepEqual(bundle.application.snapshot().memories!.entries.map(m => m.text), ["保留初稿", "另一条"]);
  } finally {
    try { await bundle.application.dispose(); } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("a delayed edit and concurrent retrieval preserve the last committed text and every use", async () => {
  const disk = new Map<string, MemoryEntry>();
  let pending: (() => Promise<void>) | undefined;
  const memory = new MemoryService({
    loadMemoryEntries: async () => [...disk.values()],
    upsertMemoryEntries: async entries => {
      if (pending) await pending();
      for (const entry of entries) disk.set(entry.id, structuredClone(entry));
    },
  });
  const entry = await memory.create({ scope: "personal", source: "user-explicit", text: "第一版" });
  let release!: () => void, enter!: () => void;
  const began = new Promise<void>(r => { enter = r; });
  const gate = new Promise<void>(r => { release = r; });
  pending = async () => { enter(); await gate; };
  const change = memory.update(entry.id, "第二版");
  await began;
  const seen = memory.selectForInjection({})[0];
  release();
  assert.ok(await change);
  await memory.flush();
  assert.equal(seen.text, "第一版");
  assert.deepEqual([disk.get(entry.id)?.text, disk.get(entry.id)?.useCount], ["第二版", 1]);
  let attempts = 0;
  pending = async () => { attempts++; throw new Error("fixture usage unavailable"); };
  assert.equal(memory.selectForInjection({})[0].useCount, 2);
  await assert.rejects(memory.flush(), /fixture usage unavailable/);
  assert.ok(attempts >= 1);
  pending = undefined;
  await memory.flush();
  assert.equal(disk.get(entry.id)?.useCount, 2);
});

test("the age reminder follows last use or confirmation and leaves session history available", async () => {
  const day = 86_400_000;
  let now = day;
  const service = new MemoryService(undefined, () => now);
  const entry = await service.create({ scope: "personal", source: "user-explicit", text: "讲义" });
  await service.captureSession("s", undefined, "原会话");
  now += day * 89;
  service.selectForInjection({});
  now += day * 2;
  assert.equal(service.snapshot().entries.find(row => row.id === entry.id)?.stale, false);
  now += day * 90;
  assert.equal(service.snapshot().entries.find(row => row.id === entry.id)?.staleReason, "age");
  assert.equal(service.snapshot().entries.find(row => row.sessionId === "s")?.stale, false);
  await service.markConflict(entry.id, false);
  assert.equal(service.snapshot().entries.find(row => row.id === entry.id)?.stale, false);
});

test("changing the age setting affects legacy age flags without removing a conflict", async () => {
  let days = 0;
  const day = 86_400_000;
  const original: MemoryEntry = { id: "long-term", scope: "project", source: "user-explicit", projectRoot: "/example",
    text: "讲义", createdAt: day, updatedAt: day * 2, useCount: 0, status: "active", stale: true, staleReason: "age" };
  const service = new MemoryService({
    loadMemoryEntries: async () => [original, { ...original, id: "conflict", staleReason: "conflict" }],
    upsertMemoryEntries: async () => {},
  }, () => 7 * day, () => days);
  await service.initialize();
  assert.deepEqual(service.snapshot().entries.map(e => e.stale), [false, true]);
  days = 5;
  assert.deepEqual(service.snapshot().entries.map(e => e.staleReason), ["age", "conflict"]);
  assert.equal(service.selectForInjection({ projectRoot: "/example" }).length, 0);
  days = 6;
  assert.equal(service.selectForInjection({ projectRoot: "/example" })[0]?.id, "long-term");
  await service.flush();
});

test("explicit deletion retains an audit reference without returning deleted text after reopen", async () => {
  const base = join(process.cwd(), "codex", "运行残留");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, "deleted-memory-"));
  const options = { dataRoot: join(root, "data"), assetsRoot: join(root, "assets"),
    workingDirectory: root, secretVault: new UnavailableSecretVault() };
  let bundle = await createHarnessApplication(options);
  try {
    await bundle.application.createMemory({ scope: "personal", source: "user-explicit", text: "合成旧条目" });
    const [entry] = bundle.application.snapshot().memories!.entries;
    assert.ok(await bundle.application.deleteMemory(entry.id));
    assert.equal(bundle.application.snapshot().memories!.entries[0].text, "");
    assert.equal((await bundle.storage.loadMemoryEntries())[0].text, "");
    const file = bundle.storage.databasePath;
    await bundle.application.dispose();
    const db = new DatabaseSync(file);
    try {
      const historical = { ...entry, status: "deleted", text: "合成历史内容" };
      db.prepare("UPDATE memory_entries SET payload_json = ? WHERE id = ?").run(JSON.stringify(historical), entry.id);
    } finally { db.close(); }
    bundle = await createHarnessApplication(options);
    const retained = bundle.application.snapshot().memories!.entries[0];
    assert.deepEqual([retained.id, retained.status, retained.text], [entry.id, "deleted", ""]);
    assert.deepEqual(bundle.memoryService.selectForInjection({}), []);
    await bundle.application.createMemory({ scope: "personal", source: "user-explicit", text: "另一条" });
    assert.equal((await bundle.storage.loadMemoryEntries()).find(row => row.id === entry.id)?.text, "合成历史内容");
  } finally {
    try { await bundle.application.dispose(); } finally { await rm(root, { recursive: true, force: true }); }
  }
});
