import { NodeProjectFilesystem } from "../../src/platform/filesystem/node-project-filesystem";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ProjectIndexService } from "../../src/features/project-indexing/project-index-service";
import { SQLiteStore } from "../../src/platform/persistence/sqlite-store";

test("a superseded index read cannot publish its record into another project and disabling survives restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "index-owners-"));
  const a = join(root, "a"), b = join(root, "b");
  const store = new SQLiteStore(join(root, "data"));
  let unblock!: () => void, entered!: () => void;
  const held = new Promise<void>(r => {unblock = r;}), reading = new Promise<void>(r => {entered = r;});
  try {
    await Promise.all([mkdir(a), mkdir(b)]);
    await writeFile(join(a, "same.txt"), "first project");
    await writeFile(join(b, "same.txt"), "second project");
    await store.initialize();
    const files = new NodeProjectFilesystem();
    const index = new ProjectIndexService(files, store);
    const original = files.readIndexFile.bind(files);
    t.mock.method(files, "readIndexFile", async (project: string, path: string) => {
      const record = await original(project, path);
      if (project === a) { entered(); await held; }
      return record;
    });
    const first = index.build(a, true);
    await reading;
    await index.build(b, true);
    unblock(); await first;
    assert.deepEqual(index.snapshot().records.map(r => r.text), ["second project"]);
    assert.equal((await index.search(b, "first project")).results.length, 0);
    await index.build(b, false);
    await store.close(); await store.initialize();
    const restarted = new ProjectIndexService(new NodeProjectFilesystem(), store);
    await restarted.initialize();
    assert.equal(restarted.snapshot().status, "disabled");
    assert.deepEqual(restarted.snapshot().records, []);
  } finally { unblock(); await store.close(); await rm(root, {recursive:true, force:true}); }
});

test("pausing during a file read preserves the in-flight path for a fresh index service", async t => {
  const root = await mkdtemp(join(tmpdir(), "index-checkpoint-"));
  const project = join(root, "project");
  const store = new SQLiteStore(join(root, "data"));
  let unblock!: () => void, entered!: () => void;
  const held = new Promise<void>(r => {unblock = r;}), reading = new Promise<void>(r => {entered = r;});
  try {
    await mkdir(project); await writeFile(join(project, "draft.txt"), "same document");
    await store.initialize();
    const files = new NodeProjectFilesystem();
    const index = new ProjectIndexService(files, store);
    const original = files.readIndexFile.bind(files);
    t.mock.method(files, "readIndexFile", async (root: string, path: string) => {
      entered(); await held; return original(root, path);
    });
    const building = index.build(project, true);
    await reading;
    const paused = await index.pause();
    assert.deepEqual(paused.pendingPaths, ["draft.txt"]);
    assert.equal(paused.checkpoint.processed, 0);
    unblock(); await building;
    await store.close(); await store.initialize();
    const restarted = new ProjectIndexService(new NodeProjectFilesystem(), store);
    await restarted.initialize();
    assert.equal(restarted.snapshot().status, "paused");
    const resumed = await restarted.resume();
    assert.equal(resumed.status, "ready");
    assert.deepEqual(resumed.checkpoint, {processed: 1, total: 1});
    assert.deepEqual(resumed.records.map(r => r.text), ["same document"]);
  } finally { unblock(); await store.close(); await rm(root, {recursive:true, force:true}); }
});

test("restoring the current index does not deserialize superseded project payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "index-latest-"));
  const store = new SQLiteStore(join(root, "data"));
  try {
    await store.initialize();
    const db = new DatabaseSync(store.databasePath);
    try {
      db.prepare("INSERT INTO project_index_snapshots(id,project_root,revision,payload_json) VALUES (?,?,?,?)")
        .run("old", "old", 0, "incomplete obsolete payload");
    } finally { db.close(); }
    const index = new ProjectIndexService(new NodeProjectFilesystem(), store);
    const disabled = await index.build("current", false);
    const restored = new ProjectIndexService(new NodeProjectFilesystem(), store);
    await restored.initialize();
    assert.deepEqual(restored.snapshot(), disabled);
  } finally { await store.close(); await rm(root, {recursive:true, force:true}); }
});

test("application index builds and live searches share the selected project's managed-file boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "scoped-project-index-"));
  const dataRoot = join(root, "workspace", "app-data"), project = join(root, "workspace");
  const assetsRoot = join(root, "assets");
  await mkdir(dataRoot, {recursive: true}); await mkdir(assetsRoot);
  const { createHarnessApplication } = await import("../../src/platform/bootstrap/create-harness-application");
  const { UnavailableSecretVault } = await import("../../src/platform/security/unavailable-secret-vault");
  const bundle = await createHarnessApplication({dataRoot, assetsRoot, workingDirectory: project, secretVault: new UnavailableSecretVault()});
  try {
    await writeFile(join(project, "lesson.txt"), "class MarkerForLesson");
    await writeFile(join(dataRoot, "example.txt"), "internal fixture text");
    const index = bundle.projectIndexService;
    const snapshot = await index.build(project, true);
    assert.deepEqual(snapshot.records.map(row => row.path), ["lesson.txt"]);
    await index.indexFile(project, "app-data/example.txt");
    assert.deepEqual((await index.search(project, "internal fixture text")).results, []);
    assert.ok((await index.search(project, "MarkerForLesson")).results.some(row => row.match === "symbol"));
  } finally { await bundle.application.dispose(); await rm(root, {recursive: true, force: true}); }
});

test("legacy records are revalidated once before being published and an unavailable project stays recoverable", async t => {
  const root = await mkdtemp(join(tmpdir(), "index-compat-")), project = join(root, "project");
  const guarded = join(project, "managed"), store = new SQLiteStore(join(root, "db"));
  const files = new NodeProjectFilesystem({protectedRoots: [guarded]});
  try {
    await store.initialize();
    const legacy = {explicit: true, status: "ready" as const, source: "index" as const, revision: 2,
      projectRoot: project, stalePaths: [], pendingPaths: [], checkpoint: {processed: 2, total: 2},
      semantic: {enabled: false, available: false}, records: ["lesson.txt", "managed/note.txt"].map(path =>
        ({path, modifiedAt: 1, text: "previous text", symbols: [], stale: false}))};
    await store.saveProjectIndexSnapshot(legacy);
    const missing = new ProjectIndexService(files, store);
    await missing.initialize();
    assert.equal(missing.snapshot().status, "paused");
    assert.deepEqual(missing.snapshot().records, []);
    assert.deepEqual(await store.loadLatestProjectIndexSnapshot(), legacy);
    await mkdir(guarded, {recursive: true});
    await writeFile(join(project, "lesson.txt"), "current lesson");
    await writeFile(join(guarded, "note.txt"), "application note");
    const restored = new ProjectIndexService(files, store);
    const list = t.mock.method(files, "listIndexPaths");
    await restored.initialize();
    assert.deepEqual(restored.snapshot().records.map(r => [r.path, r.text]), [["lesson.txt", "current lesson"]]);
    assert.equal(list.mock.callCount(), 1);
    const again = new ProjectIndexService(files, store);
    await again.initialize();
    assert.deepEqual(again.snapshot(), restored.snapshot());
    assert.equal(list.mock.callCount(), 1);
    assert.deepEqual((await missing.resume()).records.map(r => r.path), ["lesson.txt"]);
  } finally { await store.close(); await rm(root, {recursive:true, force:true}); }
});

test("bounded search distinguishes exactly 100 unique hits from a truncated live merge", async () => {
  const contents = new Map(Array.from({length: 100}, (_, i) => [`lesson-${i}.txt`, "匹配项"]));
  let reads = 0;
  const files = {indexScope: async () => ({protectedRoots: [], workspaceRoots: []}), listIndexPaths: async () => [...contents.keys()], readIndexFile: async (_root: string, path: string) => {
    reads++;
    return {path, text:contents.get(path)!, modifiedAt:1};
  }};
  const index = new ProjectIndexService(files);
  const root = process.cwd();
  await index.build(root, true);
  const exact = await index.search(root, "匹配项");
  assert.equal(exact.results.length, 100);
  assert.equal(exact.truncated, false);
  assert.equal(exact.source, "index");
  for (let i = 0; i < 500; i++) contents.set("new-" + i, "匹配项");
  await index.markDeleted(root, "removed.txt");
  reads = 0;
  const mixed = await index.search(root, "匹配项");
  assert.equal(mixed.results.length, 100);
  assert.equal(new Set(mixed.results.map(item => item.path)).size, 100);
  assert.equal(mixed.truncated, true);
  assert.equal(mixed.source, "live-fallback");
  assert.ok(reads <= 101);
});

test("a cached index is revalidated when the next host declares additional private directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "index-host-change-")), project = join(root, "workspace");
  const profile = join(project, "profile"), store = new SQLiteStore(join(root, "db"));
  try {
    await mkdir(profile, {recursive:true});
    await writeFile(join(project, "lesson.txt"), "selected lesson");
    await writeFile(join(profile, "note.txt"), "profile fixture");
    await store.initialize();
    const initial = new ProjectIndexService(new NodeProjectFilesystem(), store);
    assert.equal((await initial.build(project, true)).records.length, 2);
    await store.close(); await store.initialize();
    const isolated = new ProjectIndexService(new NodeProjectFilesystem({protectedRoots:[profile]}), store);
    await isolated.initialize();
    const current = isolated.snapshot();
    assert.deepEqual(current.records.map(record => record.path), ["lesson.txt"]);
    assert.equal("fileScope" in current, false);
    assert.equal((await isolated.search(project, "profile fixture")).results.length, 0);
  } finally { await store.close(); await rm(root, {recursive:true, force:true}); }
});
