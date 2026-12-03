import assert from "node:assert/strict";
import { SQLiteStore } from "../../src/platform/persistence/sqlite-store";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("prepackaged desktop stages every local Python host dependency and Electron entry", async () => {
  const repositoryRoot = process.cwd();
  const residue = join(repositoryRoot, "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const stagePortable = await mkdtemp(join(residue, "stage-desktop-"));
  const { stageLegacyUi } = require(join(repositoryRoot, "scripts/stage-legacy-ui.mjs"));
  try {
    const { runtimeRoot, desktopMain, harnessDist, vendorTypeScript } = await stageLegacyUi({ repositoryRoot, stagePortable });
    // Use the checkout to identify local module names. Resolving only against
    // the stage would incorrectly classify a missing dependency as external.
    const code = `
import pathlib, sys
sys.path.insert(0, str(pathlib.Path.cwd() / "scripts"))
from python_dependencies import local_imports
source, stage = map(pathlib.Path, sys.argv[1:])
local = {stage / p.name for p in source.glob("*.py")}
seen, pending = set(), [stage / "server.py"]
while pending:
    file = pending.pop()
    if file in seen: continue
    seen.add(file)
    pending.extend(map(pathlib.Path, local_imports(file, local)))
# Source-only entry points used by the historical process fixture and standalone host hook.
source_only = {"agent_runtime.py", "posix_runtime.py", "agent_host_bridge.py"}
unstaged = {p.name for p in source.glob("*.py")} - {p.name for p in stage.glob("*.py")}
assert unstaged == source_only, ("unclassified desktop modules", sorted(unstaged ^ source_only))
`;
    const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-c", code, join(repositoryRoot, "resources/viniper-ui"), runtimeRoot], { encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.ok((await stat(desktopMain)).isFile());
    assert.ok((await stat(vendorTypeScript)).isFile());
    const bootstrap = "platform/bootstrap/create-harness-application.js";
    assert.deepEqual(await readFile(join(harnessDist, bootstrap)), await readFile(join(repositoryRoot, "dist/src", bootstrap)));
    for (const runtime of [join(runtimeRoot, "harness-runtime"), join(repositoryRoot, "resources/viniper-ui/harness-runtime")]) {
      const compiledDesktop = join(runtime, "dist/src/platform/desktop");
      const files = await readdir(compiledDesktop);
      assert.ok(files.includes("desktop-application.js"));
      for (const standalone of ["main.js", "preload.js", "skills", "agent-helpers", "plugins"]) assert.ok(!files.includes(standalone), standalone);
      for (const folder of ["skills", "agent-helpers", "plugins"]) assert.ok((await readdir(join(runtime, folder))).length > 0);
    }
    const desktop = join(stagePortable, "resources", "app");
    const pkg = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));
    assert.equal(pkg.viniperProfile, "preview");
    for (const file of ["preload.js", "platform-runtime.js", "mac-keychain-vault.js"]) assert.ok((await stat(join(desktop, file))).isFile());
  } finally {
    await rm(stagePortable, { recursive: true, force: true });
  }
});

test("the staged desktop resumes a real file-tool stream without submitting it twice", {timeout: 45000}, async t => {
  const repositoryRoot = process.cwd();
  const residue = join(repositoryRoot, "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const stage = await mkdtemp(join(residue, "staged-run-"));
  const root = await mkdtemp(join(residue, "staged-profile-"));
  try {
    const { stageLegacyUi } = require(join(repositoryRoot, "scripts/stage-legacy-ui.mjs"));
    const { runtimeRoot } = await stageLegacyUi({repositoryRoot, stagePortable: stage});
    const stream = require(join(runtimeRoot, "static/agent-stream.js"));
    const prior = {timestamp: 7, runId: "historical", level: "warn" as const, code: "old.event"};
    const seed = new SQLiteStore(join(root, "harness/harness-runtime"));
    try {
      await seed.initialize();
      await seed.saveSetting("cp7.diagnostics", [{ ...prior, message: "legacy-private-fixture" }]);
      const storedEvent = { ...prior, timestamp: 8, code: "old.tool", command: "legacy-command-fixture" };
      seed.appendDiagnosticEntries([storedEvent]);
    } finally { await seed.close(); }
    const host = spawn(process.platform === "win32" ? "python" : "python3",
      ["-I", "-B", "tests/fixtures/harness-ui-server.py", "--port", "0", "--root", root, "--staged-ui", runtimeRoot],
      {stdio: ["pipe", "pipe", "pipe"], windowsHide: true});
    const exited = once(host, "close");
    let stderr = "";
    host.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
    t.signal.addEventListener("abort", () => host.kill(), {once: true});
    try {
      const lines = createInterface({input: host.stdout});
      let address: {port: number; workspace: string} | undefined;
      for await (const line of lines) {
        if (!line.startsWith('{"fixture":')) continue;
        address = JSON.parse(line);
        break;
      }
      assert.ok(address, stderr || "staged desktop exited before reporting its listening address");
      const { port, workspace } = address;
      const request = (path: string, init?: RequestInit) => fetch("http://127.0.0.1:" + port + path, {...init, signal: t.signal});
      const created = await request("/api/sessions", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({mode: "viniper", name: "staged smoke", permission_mode: "fullAccess", workdir: workspace})});
      assert.equal(created.ok, true, await created.clone().text());
      const {session_id: sid} = await created.json();
      const response = await stream.startRun(request, sid, {mode: "viniper", model: "demo-default", permission_mode: "fullAccess", message: "读取文件：harness-local.txt"});
      const run = response.headers.get("x-viniper-run-id");
      const events: {sequence: number; run_id: string; type: string; status?: string}[] = [];
      type Event = typeof events[number];
      const disconnect = new Error("end first subscription");
      await assert.rejects(stream.readJsonEvents(response.body, (event: Event) => { events.push(event); throw disconnect; }), error => error === disconnect);
      assert.equal(events[0].sequence, 1);
      const resumed = await stream.resumeRun(request, sid, run, events[0].sequence);
      assert.ok(resumed.ok);
      await stream.readJsonEvents(resumed.body, (event: Event) => events.push(event));
      assert.deepEqual(events.map(event => event.sequence), events.map((_, index) => index + 1));
      assert.ok(events.every(event => event.run_id === run));
      for (const type of ["tool_start", "tool_result", "done"]) assert.equal(events.filter(event => event.type === type).length, 1);
      const terminal = await stream.confirmRunState(request, sid, run);
      assert.equal(terminal.kind, "terminal");
      assert.equal(terminal.run.status, "completed");
      assert.equal(events.at(-1)?.status, terminal.run.status);
      const session = await (await request("/api/sessions/" + sid)).json();
      const message = session.messages.at(-1);
      assert.match(message.content, /HARNESS_LOCAL_READ_OK/u);
      assert.deepEqual(message.segments.map((s: {type: string}) => s.type), ["thinking", "tool_start", "tool_result", "thinking", "text"]);
      const disk = JSON.parse(await readFile(join(root, "data/sessions.json"), "utf8"));
      assert.equal(disk[sid].messages.at(-1).content, message.content);
      const { showDiagnostics } = require(join(stage, "resources/app/diagnostics-dialog.js"));
      const saved = join(root, "local-report.json");
      let savePrompts = 0;
      const dialog = {
        async showMessageBox(_window: unknown, options: {type: string; buttons: string[]}) {
          assert.equal(options.type, "info");
          return {response: options.buttons.indexOf("导出本地诊断…")};
        },
        async showSaveDialog() { savePrompts++; return {filePath: saved}; },
        showErrorBox(_title: string, reason: string) { assert.fail(reason); },
      };
      await showDiagnostics(dialog, undefined, "http://127.0.0.1:" + port, "Viniper");
      assert.equal(savePrompts, 1);
      const preview = JSON.parse(await readFile(saved, "utf8"));
      assert.equal(preview.containsMessageBodies, false);
      assert.deepEqual(preview.fields.filter((row: {runId: string}) => row.runId === prior.runId), [
        prior, { ...prior, timestamp: 8, code: "old.tool" },
      ]);
      assert.ok(preview.fields.some((row: {code: string}) => row.code === "run.completed"));
      assert.equal(JSON.stringify(preview).includes("HARNESS_LOCAL_READ_OK"), false);
      const report = await request("/api/diagnostics/report");
      assert.equal(report.status, 200);
      assert.match(report.headers.get("content-disposition") || "", /attachment/);
      assert.deepEqual(await report.json(), preview);
      // The server sends the last bytes before the ASGI response releases its folder.
      const scratch = join(root, "harness/harness-runtime");
      for (let i = 0; i < 40 && (await readdir(scratch)).some(f => f.startsWith("diagnostics-")); i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.deepEqual((await readdir(scratch)).filter(f => f.startsWith("diagnostics-")), []);
      // This synthetic project contains the native profile, CLI account and ordinary lesson files.
      await mkdir(join(root, "claude"), {recursive: true});
      await writeFile(join(root, "data/profile-note.txt"), "isolated profile fixture");
      await writeFile(join(root, "claude/account-note.txt"), "isolated account fixture");
      const createIndexSession = await request("/api/sessions", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({mode: "viniper", name: "index scope", workdir: root, permission_mode: "fullAccess"})});
      assert.equal(createIndexSession.ok, true, await createIndexSession.clone().text());
      const indexedSession = await createIndexSession.json();
      const firstSearch = await (await request("/api/project-index?session_id=" + indexedSession.session_id + "&query=harness-local")).json();
      assert.equal(firstSearch.source, "live-fallback");
      assert.equal(firstSearch.truncated, false);
      assert.ok(firstSearch.entries.some((entry: {path: string}) => entry.path === "project/harness-local.txt"));
      const beforeBuild = new DatabaseSync(join(scratch, "harness.sqlite"), {readOnly: true});
      try { assert.equal(beforeBuild.prepare("SELECT id FROM project_index_snapshots WHERE project_root=?").get(root), undefined); }
      finally { beforeBuild.close(); }
      const listing = await (await request("/api/project-index?session_id=" + indexedSession.session_id)).json();
      assert.equal(listing.status, "ready", listing.reason);
      assert.ok(listing.entries.some((entry: {path: string}) => entry.path === "project/harness-local.txt"));
      const db = new DatabaseSync(join(scratch, "harness.sqlite"), {readOnly: true});
      try {
        const row = db.prepare("SELECT payload_json FROM project_index_snapshots WHERE project_root=?").get(root);
        const records = JSON.parse(String(row?.payload_json)).records as Array<{path:string}>;
        assert.ok(records.some(record => record.path === "project/harness-local.txt"));
        assert.ok(records.every(record => !/^(?:data|claude)\//.test(record.path)));
      } finally { db.close(); }
    } finally {
      host.stdin.end();
      const timer = setTimeout(() => host.kill(), 5000);
      try {
        const [code] = await exited;
        assert.equal(code, 0, stderr);
      } finally { clearTimeout(timer); }
    }
  } finally { await Promise.all([stage, root].map(dir => rm(dir, {recursive: true, force: true}))); }
});
