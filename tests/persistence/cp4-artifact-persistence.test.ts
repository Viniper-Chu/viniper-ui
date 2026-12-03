import { NodeArtifactFiles } from "../../src/platform/filesystem/node-artifact-files";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ArtifactRetentionService } from "../../src/features/artifact-retention/artifact-retention-service";
import type { ManagedArtifactRecord } from "../../src/core/artifact-contracts";
import { test } from "node:test";
import { ManagedArtifactService } from "../../src/features/tool-output/managed-artifact-service";
import { SQLiteStore } from "../../src/platform/persistence/sqlite-store";

test("CP4 artifact references survive SQLite restart without storing output in the snapshot", async () => {
  const tempRoot = join(process.cwd(), "codex", "运行残留");
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "cp4-sqlite-artifacts-"));
  const first = new SQLiteStore(root);
  const second = new SQLiteStore(root);
  try {
    await first.initialize();
    const service = new ManagedArtifactService({ files: new NodeArtifactFiles(root), persistence: first, now: () => 50 });
    await service.initialize();
    const result = await service.writeText({ sessionId: "session-1", runId: "run-1", kind: "tool-output", text: "managed output", regenerable: false });
    assert.equal(result.ok, true);
    await first.close();
    await second.initialize();
    const restored = new ManagedArtifactService({ files: new NodeArtifactFiles(root), persistence: second });
    await restored.initialize();
    assert.equal(restored.list().length, 1);
    assert.equal(restored.list()[0].runId, "run-1");
    assert.equal(JSON.stringify(restored.snapshot()).includes("managed output"), false);
  } finally {
    await first.close().catch(() => undefined);
    await second.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite expiry and cleanup agree at exact deadlines and preserve unknown historical policies", async () => {
  const directory = join(process.cwd(), "codex", "运行残留");
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(join(directory, "artifact-deadlines-"));
  const store = new SQLiteStore(root);
  try {
    await store.initialize();
    const createdAt = 37;
    const day = 86_400_000;
    const record: ManagedArtifactRecord = {
      id: "review", runId: "run", sessionId: "session", relativePath: "artifacts/run/review.txt",
      kind: "review", state: "complete", sizeBytes: 5, createdAt, regenerable: true, retention: "7d",
    };
    for (const retention of ["7d", "30d", "90d", "never", "unknown"] as const) {
      // Simulate a record written by another version of the application.
      await store.saveArtifact({ ...record, id: retention, retention: retention as ManagedArtifactRecord["retention"] });
    }
    await store.saveArtifact({ ...record, id: "formal", regenerable: false });
    const inspect = new DatabaseSync(store.databasePath, { readOnly: true });
    try {
      const rows = inspect.prepare("SELECT id, expires_at FROM file_references ORDER BY id").all();
      assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, row.expires_at])), {
        "7d": createdAt + 7 * day, "30d": createdAt + 30 * day, "90d": createdAt + 90 * day,
        never: null, unknown: null, formal: createdAt + 7 * day,
      });
    } finally { inspect.close(); }
    let now = createdAt + 7 * day - 1;
    const cleanup = new ArtifactRetentionService({
      list: () => store.loadArtifacts(), remove: id => store.deleteArtifact(id), now: () => now,
    });
    assert.deepEqual((await cleanup.cleanup()).removed, []);
    for (const days of [7, 30, 90]) {
      now = createdAt + days * day;
      assert.deepEqual((await cleanup.cleanup()).removed, [`${days}d`]);
    }
    assert.deepEqual((await store.loadArtifacts()).map(r => r.id).sort(), ["formal", "never", "unknown"]);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
