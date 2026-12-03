import assert from "node:assert/strict";
import { fork, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { startRuntimeOwner } from "../../src/platform/runtime-host/local-runtime-host";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { createHarnessApplication } from "../../src/platform/bootstrap/create-harness-application";
import { acquireDataRootLease, DataRootBusyError } from "../../src/platform/persistence/data-root-lease";
import { openRuntimeConnection } from "../../src/platform/runtime-host/runtime-connection";
import { UnavailableSecretVault } from "../../src/platform/security/unavailable-secret-vault";

test("a running owner remains exclusive even when its compatibility record is moved", async () => {
  const root = await mkdtemp(join(tmpdir(), "writer-guard-"));
  const path = join(root, ".agent-harness-write-lock.json");
  const first = await acquireDataRootLease(root, "first");
  try {
    await rename(path, path + ".hold");
    await assert.rejects(async () => { const other = await acquireDataRootLease(root, "second"); await other.release(); }, DataRootBusyError);
  } finally {
    await rename(path + ".hold", path);
    await first.release();
    await rm(root, {recursive: true, force: true});
  }
});

test("a new process can open saved sessions after its IPC owner dies without closing", {timeout: 20000}, async () => {
  const root = await mkdtemp(join(tmpdir(), "owner-recovery-"));
  const dataRoot = join(root, "data");
  const script = `
    const {join} = require("node:path");
    const [base, root] = process.argv.slice(1);
    const {createHarnessApplication} = require(join(base, "bootstrap/create-harness-application.js"));
    const {startRuntimeOwner} = require(join(base, "runtime-host/local-runtime-host.js"));
    const {UnavailableSecretVault} = require(join(base, "security/unavailable-secret-vault.js"));
    (async () => {
      const bundle = await createHarnessApplication({dataRoot: root, workingDirectory: root, assetsRoot: process.cwd(), secretVault: new UnavailableSecretVault()});
      const owner = await startRuntimeOwner({dataRoot: root, service: bundle.application, ownerId:"interrupted owner"});
      const session = await bundle.application.createSession();
      await bundle.application.renameSession(session.id, "退出前保存");
      await bundle.runtime.flushPersistence();
      console.log(JSON.stringify({endpoint: owner.endpoint, id: session.id}));
    })().catch(e => { console.error(e.message); process.exitCode = 1; });
  `;
  await mkdir(dataRoot);
  const child = spawn(process.execPath, ["-e", script, resolve(__dirname, "../../src/platform"), dataRoot], {stdio:["ignore","pipe","pipe"]});
  const exited = once(child, "close");
  const lines = createInterface({input: child.stdout});
  let endpoint: string | undefined;
  try {
    const [line] = await Promise.race([once(lines, "line"), exited.then(() => { throw new Error("fixture exited before listening"); })]);
    const ready = JSON.parse(line);
    endpoint = ready.endpoint;
    child.kill("SIGKILL");
    await exited;
    const connection = await openRuntimeConnection(dataRoot, "next owner", async () =>
      (await createHarnessApplication({dataRoot, workingDirectory: root, assetsRoot: process.cwd(), secretVault: new UnavailableSecretVault()})).application);
    try {
      const snapshot = "getSnapshot" in connection.application ? await connection.application.getSnapshot() : connection.application.snapshot();
      assert.equal(snapshot.sessions.find(session => session.id === ready.id)?.title, "退出前保存");
      const marker = JSON.parse(await readFile(join(dataRoot, ".agent-harness-write-lock.json"), "utf8"));
      assert.equal(marker.pid, process.pid);
    } finally { await connection.dispose(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    lines.close();
    if (endpoint && process.platform !== "win32" && (await lstat(endpoint).catch(() => undefined))?.isSocket()) await unlink(endpoint);
    await rm(root, {recursive:true, force:true});
  }
});

test("contending processes elect one writer after a legacy PID exits", {timeout: 20000}, async () => {
  const root = await mkdtemp(join(tmpdir(), "stale-writer-"));
  const marker = join(root, ".agent-harness-write-lock.json");
  const predecessor = spawnSync(process.execPath, ["-e",
    "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({pid:process.pid,owner:'legacy'}))", marker]);
  assert.equal(predecessor.status, 0);
  const children = Array.from({length: 6}, () => {
    const child = fork(resolve("tests/fixtures/contend-for-owner.cjs"), [resolve(__dirname, "../../src/platform"), root], {silent: true});
    return {child, ready: once(child, "message"), exited: once(child, "exit")};
  });
  try {
    await Promise.all(children.map(c => c.ready));
    const results = await Promise.all(children.map(({child}) => {
      const reply = once(child, "message");
      child.send("acquire");
      return reply;
    }));
    const winners = results.flat().filter(status => status === "acquired");
    assert.equal(winners.length, 1);
    assert.equal(results.flat().filter(status => status === "busy").length, children.length - 1);
    assert.equal(JSON.parse(await readFile(marker, "utf8")).pid, children[results.findIndex(([status]) => status === "acquired")].child.pid);
  } finally {
    children.forEach(({child}) => { if (child.connected) child.disconnect(); });
    await Promise.all(children.map(c => c.exited));
    await rm(root, {recursive: true, force: true});
  }
});

test("IPC recovery preserves a reserved path occupied by a file or a live listener", {skip: process.platform === "win32"}, async () => {
  const root = await mkdtemp(join(tmpdir(), "reserved-socket-"));
  const bundle = await createHarnessApplication({dataRoot: root, workingDirectory: root, assetsRoot: process.cwd(), secretVault: new UnavailableSecretVault()});
  const options = {dataRoot: root, service: bundle.application, ownerId: "recovery"};
  let listener: net.Server | undefined, endpoint: string | undefined;
  try {
    const initial = await startRuntimeOwner(options);
    endpoint = initial.endpoint;
    await initial.dispose();
    await writeFile(endpoint, "preserve", {flag:"wx"});
    await assert.rejects(startRuntimeOwner(options), {code: "EADDRINUSE"});
    assert.equal(await readFile(endpoint, "utf8"), "preserve");
    await unlink(endpoint);
    let connections = 0;
    listener = net.createServer(socket => { connections++; socket.end(); });
    listener.listen(endpoint);
    await once(listener, "listening");
    await assert.rejects(startRuntimeOwner(options), {code: "EADDRINUSE"});
    assert.ok(listener.listening && (await lstat(endpoint)).isSocket());
    assert.equal(connections, 1);
  } finally {
    if (listener?.listening) await new Promise<void>(resolve => listener!.close(() => resolve()));
    if (endpoint) await rm(endpoint, {force:true});
    await bundle.application.dispose();
    await rm(root, {recursive:true, force:true});
  }
});
