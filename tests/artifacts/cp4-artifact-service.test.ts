import { ArtifactRetentionService } from "../../src/features/artifact-retention/artifact-retention-service";
import { NodeArtifactFiles } from "../../src/platform/filesystem/node-artifact-files";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ArtifactPersistence } from "../../src/core/ports";
import { ManagedArtifactRecord } from "../../src/core/artifact-contracts";
import { ManagedArtifactService } from "../../src/features/tool-output/managed-artifact-service";

class MemoryArtifacts implements ArtifactPersistence {
  records = new Map<string, ManagedArtifactRecord>();
  async loadArtifacts() { return [...this.records.values()]; }
  async saveArtifact(record: ManagedArtifactRecord) { this.records.set(record.id, structuredClone(record)); }
  async deleteArtifact(id: string) { this.records.delete(id); }
}

test("CP4 artifact service stores complete tool output and returns bounded continuation", async () => {
  const tempRoot = join(process.cwd(), "codex", "运行残留");
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "cp4-artifacts-"));
  try {
    const service = new ManagedArtifactService({ files: new NodeArtifactFiles(root), persistence: new MemoryArtifacts(), now: () => 100 });
    await service.initialize();
    const written = await service.writeText({ sessionId: "session-1", runId: "run-1", kind: "tool-output", text: "0123456789", regenerable: false });
    assert.equal(written.ok, true);
    if (!written.ok) return;
    const first = await service.read({ artifactId: written.record.id, runId: "run-1", offset: 0, maxBytes: 4 });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.text, "0123");
    assert.equal(first.nextOffset, 4);
    const second = await service.read({ artifactId: written.record.id, runId: "run-1", offset: 4, maxBytes: 99 });
    if (!second.ok) return;
    assert.equal(second.text, "456789");
    const denied = await service.read({ artifactId: written.record.id, runId: "run-2", offset: 0, maxBytes: 4 });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, "ARTIFACT_NOT_OWNED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CP4 artifact write failure is explicit and never silently projects the full result", async () => {
  const tempRoot = join(process.cwd(), "codex", "运行残留");
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "cp4-artifact-failure-"));
  try {
    await writeFile(join(root, "artifacts"), "not-a-directory", "utf8");
    const service = new ManagedArtifactService({ files: new NodeArtifactFiles(root), persistence: new MemoryArtifacts(), now: () => 100 });
    await service.initialize();
    const result = await service.writeText({ sessionId: "s", runId: "r", kind: "tool-output", text: "sensitive complete output", regenerable: false });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, "ARTIFACT_WRITE_FAILED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shortened registered output cannot return a continuation that makes no progress", async t => {
  const root = await mkdtemp(join(process.cwd(), "codex", "运行残留", "artifact-range-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ManagedArtifactService({ files: new NodeArtifactFiles(root), persistence: new MemoryArtifacts() });
  const log = join(root, "stdout.log");
  await writeFile(log, "12345678");
  const record = await service.registerExistingFile({ absolutePath: log, kind: "terminal-output", sessionId: "s", runId: "r" });
  await truncate(log, 3);
  const result = await service.read({ artifactId: record.id, runId: "r", offset: 3, maxBytes: 4 });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "ARTIFACT_READ_FAILED");
  await assert.rejects(service.registerExistingFile({ absolutePath: root, kind: "audit", sessionId: "s", runId: "r" }));
});

test("incomplete output remains distinguishable from committed output after a catalog failure", async t => {
  const root = await mkdtemp(join(process.cwd(), "codex", "运行残留", "artifact-commit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = new MemoryArtifacts();
  const save = catalog.saveArtifact.bind(catalog);
  catalog.saveArtifact = async record => {
    if (record.state === "complete") throw new Error("catalog unavailable");
    await save(record);
  };
  const service = new ManagedArtifactService({ files: new NodeArtifactFiles(root), persistence: catalog });
  const result = await service.captureToolResult({
    sessionId: "s", runId: "r", toolName: "project.read", text: "formal tool result", isError: false,
  });
  assert.equal(result.ok, false);
  const [pending] = service.list();
  assert.equal(pending.state, "incomplete");
  assert.equal(await readFile(join(root, pending.relativePath), "utf8"), "formal tool result");
  const restored = new ManagedArtifactService({ files: new NodeArtifactFiles(root), persistence: catalog });
  await restored.initialize();
  assert.deepEqual(restored.list(), service.list());
  const read = await restored.read({ artifactId: pending.id, runId: "r" });
  assert.equal(read.ok, false);
  assert.equal(read.error.code, "ARTIFACT_INCOMPLETE");
  await assert.rejects(service.registerExistingFile({
    absolutePath: join(root, pending.relativePath), kind: "audit", sessionId: "s", runId: "r",
  }), /catalog unavailable/);
  assert.deepEqual(service.list(), restored.list());
});

test("model receives complete mid-sized Chinese output and valid UTF-8 on both sides of an omitted range", async t => {
  const root = await mkdtemp(join(process.cwd(), "codex", "运行残留", "artifact-projection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ManagedArtifactService({ files: new NodeArtifactFiles(root), persistence: new MemoryArtifacts() });
  async function capture(text: string) {
    const result = await service.captureToolResult({ sessionId: "s", runId: "r", toolName: "math.check", text, isError: false });
    assert.equal(result.ok, true);
    return result.record;
  }
  const budget = 8192;
  const headText = "�" + "x".repeat(budget - 4);
  const tailText = "z".repeat(budget - 4) + "�";
  const fullText = headText + "数学" + " ".repeat(budget - 5);
  assert.equal(Buffer.byteLength(fullText), 2 * budget);
  assert.equal(await service.modelProjection(await capture(fullText)), fullText);
  const longText = headText + "数" + "中".repeat(100) + "🧮" + tailText;
  const record = await capture(longText);
  const skipped = `\n… 中间内容已存入受管产物 ${record.id}，可按范围续读 …\n`;
  assert.equal(await service.modelProjection(record), headText + skipped + tailText);
  const exact = await service.read({ artifactId: record.id, runId: "r", offset: budget - 1, maxBytes: 3 });
  assert.equal(exact.ok, true);
  assert.equal(exact.text, "数");
  assert.equal(exact.nextOffset, budget + 2);
});

test("cleanup keeps a formal registration of the same output readable after restart", async t => {
  const root = await mkdtemp(join(process.cwd(), "codex", "运行残留", "artifact-shared-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = new MemoryArtifacts();
  const options = { files: new NodeArtifactFiles(root), persistence: catalog, now: () => 1 };
  const service = new ManagedArtifactService(options);
  const review = await service.writeText({ sessionId: "s", runId: "r", kind: "review", text: "正式记录", regenerable: true, retention: "7d" });
  assert.equal(review.ok, true);
  const formal = await service.registerExistingFile({ sessionId: "s", runId: "r", kind: "audit", absolutePath: join(root, review.record.relativePath) });
  const cleanup = new ArtifactRetentionService({ list: () => service.list(), remove: id => service.remove(id), now: () => 8 * 86_400_000 });
  const [first, second] = await Promise.all([cleanup.cleanup(), cleanup.cleanup()]);
  assert.deepEqual([...first.removed, ...second.removed], [review.record.id]);
  const restored = new ManagedArtifactService(options);
  await restored.initialize();
  const result = await restored.read({ artifactId: formal.id, runId: "r" });
  assert.equal(result.ok, true);
  assert.equal(result.text, "正式记录");
});

test("interrupted removal has a durable retryable record and keeps the file if the first catalog write fails", async t => {
  const root = await mkdtemp(join(process.cwd(), "codex", "运行残留", "artifact-removal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = new MemoryArtifacts();
  const options = { files: new NodeArtifactFiles(root), persistence: catalog };
  const service = new ManagedArtifactService(options);
  const output = await service.writeText({ sessionId: "s", runId: "r", kind: "review", text: "可重建", regenerable: true, retention: "7d" });
  assert.equal(output.ok, true);
  const id = output.record.id;
  const save = catalog.saveArtifact.bind(catalog);
  catalog.saveArtifact = async () => { throw new Error("catalog offline"); };
  await assert.rejects(service.remove(id), /catalog offline/);
  assert.deepEqual(service.list(), [output.record]);
  assert.equal(await readFile(join(root, output.record.relativePath), "utf8"), "可重建");
  catalog.saveArtifact = save;
  const erase = catalog.deleteArtifact.bind(catalog);
  catalog.deleteArtifact = async () => { throw new Error("interrupted"); };
  await assert.rejects(service.remove(id), /interrupted/);
  const restored = new ManagedArtifactService(options);
  await restored.initialize();
  assert.equal(restored.list()[0].state, "incomplete");
  await assert.rejects(readFile(join(root, output.record.relativePath)), { code: "ENOENT" });
  catalog.deleteArtifact = erase;
  assert.equal(await restored.remove(id), true);
  assert.deepEqual(await catalog.loadArtifacts(), []);
  assert.equal(await restored.remove(id), false);
});
