import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createHarnessApplication } from "../../src/platform/bootstrap/create-harness-application";
import { createCliApplicationPort } from "../../src/platform/cli/application-port";
import { UnavailableSecretVault } from "../../src/platform/security/unavailable-secret-vault";

test("CP7 desktop and CLI consume one application service for archive, settings, diagnostics, and update boundaries", async () => {
  const root = await mkdtemp(join(resolve(process.cwd(), "codex", "运行残留"), "cp7-application-services-"));
  const project = await mkdtemp(join(root, "project-"));
  const dataRoot = join(root, "data");
  const fixture = await createHarnessApplication({
    dataRoot,
    workingDirectory: project,
    assetsRoot: dataRoot,
    secretVault: new UnavailableSecretVault(),
    demoDelayMs: 1,
    defaultProjectAccess: { enabled: true, selectedBy: "cli-explicit" },
  });
  try {
    const snapshot = fixture.application.snapshot();
    assert.equal(snapshot.settings?.closeBehavior, "ask");
    assert.equal(snapshot.settings?.diagnosticsConsent, false);
    const cli = createCliApplicationPort(fixture.application);
    assert.equal((await cli.checkUpdates!("preview") as { status: string }).status, "unavailable");
    await cli.setProductSetting!("maxConcurrentRuns", 4);
    assert.equal(fixture.application.snapshot().settings?.maxConcurrentRuns, 4);
    const archivePath = join(root, "export.vharchive.json");
    await cli.exportArchive!({ targetPath: archivePath, scope: { kind: "all" } });
    const archive = JSON.parse(await readFile(archivePath, "utf8")) as { manifest: { schemaVersion: number }; data: { sessions: unknown[]; secrets?: unknown } };
    assert.equal(archive.manifest.schemaVersion, 1);
    assert.ok(archive.data.sessions.length >= 1);
    assert.equal("secrets" in archive.data, false);
    const diagnostic = await cli.getDiagnosticsPreview!("missing-run");
    assert.equal(diagnostic.containsCredentialValues, false);
  } finally {
    await fixture.application.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop shutdown waits for the other owners and closes SQLite after a runtime flush failure", async t => {
  const parent = join(process.cwd(), "codex", "运行残留");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "shutdown-owners-"));
  const bundle = await createHarnessApplication({
    dataRoot: join(root, "data"), assetsRoot: join(root, "assets"), workingDirectory: root,
    secretVault: new UnavailableSecretVault(),
  });
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const terminalDispose = bundle.terminalService.dispose.bind(bundle.terminalService);
  t.mock.method(bundle.terminalService, "dispose", async () => { await gate; await terminalDispose(); calls.push("terminal"); });
  t.mock.method(bundle.runtime, "flushPersistence", async () => { calls.push("runtime"); throw new Error("fixture runtime flush"); });
  const close = bundle.storage.close.bind(bundle.storage);
  t.mock.method(bundle.storage, "close", async () => { await close(); calls.push("storage"); });
  try {
    const stop = bundle.application.dispose();
    assert.equal(bundle.application.dispose(), stop);
    let finished = false;
    const observed = assert.rejects(stop, /fixture runtime flush/).then(() => { finished = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    const early = finished;
    release();
    await observed;
    assert.equal(early, false);
    assert.ok(calls.includes("terminal"));
    assert.equal(calls.at(-1), "storage");
    await assert.rejects(bundle.storage.loadMemoryEntries());
  } finally {
    release();
    await close();
    await rm(root, { recursive: true, force: true });
  }
});
