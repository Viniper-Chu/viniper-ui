import { requireExtensionEndpoint } from "../../src/features/extensions/extension-endpoint";
import { MemoryExtensionStore } from "../fixtures/memory-extension-store";
import assert from "node:assert/strict";
import { readdir, cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { NodeExtensionPackages } from "../../src/platform/filesystem/node-extension-packages";
import { ExtensionManager } from "../../src/features/extensions/extension-manager";
import { ManagedPluginProcessHost } from "../../src/platform/process/managed-plugin-process";
import { ToolRegistry } from "../../src/features/tools/tool-registry";

async function makeFixture(): Promise<{ root: string; packageRoot: string; cleanup(): Promise<void> }> {
  const root = await mkdtemp(join(process.cwd(), "codex", "运行残留", "cp5-extension-"));
  const packageRoot = join(root, "fixture-package");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(join(packageRoot, "extension.json"), JSON.stringify({
    manifestVersion: 1,
    id: "fixture.echo",
    name: "Fixture Echo",
    version: "1.0.0",
    kind: "executable-plugin",
    source: "local",
    capabilities: ["tools:fixture.echo"],
    tools: ["fixture.echo"],
    entry: "index.cjs",
  }), "utf8");
  await writeFile(join(packageRoot, "index.cjs"), [
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', chunk => input += chunk);",
    "process.stdin.on('end', () => { const request = JSON.parse(input); const payload = request.payload ?? request; process.stdout.write(JSON.stringify({ ok: true, echo: payload.text }) + '\\n'); });",
  ].join("\n"), "utf8");
  return { root, packageRoot, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("CP5 红测：受管暂存拒绝公网来源并校验本地清单", async () => {
  const fixture = await makeFixture();
  try {
    const packages = new NodeExtensionPackages({ dataRoot: fixture.root });
    assert.throws(() => requireExtensionEndpoint("https://example.com/market.json"), /OUTBOUND_NETWORK_BLOCKED/u);
    await assert.rejects(
      packages.stage({ source: "community", location: "https://example.com/fixture.zip" }),
      /OUTBOUND_NETWORK_BLOCKED/u,
    );
    const staged = await packages.stage({ source: "local", location: fixture.packageRoot });
    assert.equal(staged.manifest.id, "fixture.echo");
    assert.equal(staged.source, "local");
    assert.notEqual(staged.packagePath, fixture.packageRoot);
    const marketplace = join(fixture.root, "marketplace");
    await mkdir(marketplace, { recursive: true });
    await cp(fixture.packageRoot, join(marketplace, "fixture-echo"), { recursive: true });
    const checked = await packages.inspectMarketplaceDirectory({ source: "marketplace-fixture", directory: marketplace });
    assert.deepEqual(checked.map((item) => item.manifest.id), ["fixture.echo"]);
    const marketStage = await packages.stageMarketplacePackage({ source: "marketplace-fixture", directory: marketplace, packageId: "fixture.echo" });
    assert.equal(marketStage.manifest.source, "marketplace-fixture");
  } finally {
    await fixture.cleanup();
  }
});

test("CP5 红测：未信任插件不执行，更新需确认且保留 current/previous，运行快照冻结", async () => {
  const fixture = await makeFixture();
  try {
    const packages = new NodeExtensionPackages({ dataRoot: fixture.root });
    const persistence = new MemoryExtensionStore();
    const manager = new ExtensionManager({
      persistence,
      packages,
      processHost: new ManagedPluginProcessHost({ dataRoot: fixture.root }),
    });
    await manager.initialize();
    const staged = await manager.stage({ source: "local", location: fixture.packageRoot });
    await manager.install(staged.stagingId);
    assert.equal((await manager.executeTool("fixture.echo", "fixture.unknown", { text: "blocked" })).executionCount, 0);
    assert.equal((await manager.execute("fixture.echo", { text: "blocked" })).ok, false);
    assert.equal((await manager.execute("fixture.echo", { text: "blocked" })).executionCount, 0);
    await manager.trust("fixture.echo", "1.0.0");
    await manager.setEnabled("fixture.echo", true);
    const beforeUpdate = manager.beginRunSnapshot();
    const result = await manager.execute("fixture.echo", { text: "allowed" }, beforeUpdate);
    assert.deepEqual(result, { ok: true, value: { ok: true, echo: "allowed" }, executionCount: 1 });
    const updatedPackageRoot = join(fixture.root, "fixture-package-v2");
    await cp(fixture.packageRoot, updatedPackageRoot, { recursive: true });
    await writeFile(join(updatedPackageRoot, "extension.json"), JSON.stringify({
      manifestVersion: 1,
      id: "fixture.echo",
      name: "Fixture Echo",
      version: "2.0.0",
      kind: "executable-plugin",
      source: "local",
      capabilities: ["tools:fixture.new"],
      tools: ["fixture.new"],
      entry: "index.cjs",
    }), "utf8");
    const updated = await manager.stage({ source: "local", location: updatedPackageRoot });
    await manager.requestUpdate("fixture.echo", updated.stagingId);
    assert.equal((manager.snapshot().records ?? []).find((item) => item.id === "fixture.echo")?.current?.version, "1.0.0");
    await manager.confirmUpdate("fixture.echo");
    const afterUpdate = (manager.snapshot().records ?? []).find((item) => item.id === "fixture.echo");
    assert.equal(afterUpdate?.current?.version, "2.0.0");
    assert.equal(afterUpdate?.previous?.version, "1.0.0");
    assert.equal((await manager.execute("fixture.echo", { text: "frozen" }, beforeUpdate)).ok, true);
    assert.equal((await manager.executeTool("fixture.echo", "fixture.echo", { text: "old tool during update" }, beforeUpdate)).ok, true);
    assert.equal((manager.snapshot().records ?? []).find((item) => item.id === "fixture.echo")?.trust, "untrusted");
    await manager.trust("fixture.echo", "2.0.0");
    await manager.setEnabled("fixture.echo", true);
    const beforeRollback = manager.beginRunSnapshot();
    await manager.requestRollback("fixture.echo");
    assert.equal((manager.snapshot().records ?? []).find((item) => item.id === "fixture.echo")?.current?.version, "2.0.0");
    await manager.confirmRollback("fixture.echo");
    assert.equal((manager.snapshot().records ?? []).find((item) => item.id === "fixture.echo")?.current?.version, "1.0.0");
    assert.equal((await manager.executeTool("fixture.echo", "fixture.new", { text: "new tool during rollback" }, beforeRollback)).ok, true);
    const restarted = new ExtensionManager({
      persistence,
      packages: new NodeExtensionPackages({ dataRoot: fixture.root }),
      processHost: new ManagedPluginProcessHost({ dataRoot: fixture.root }),
    });
    await restarted.initialize();
    const restored = (restarted.snapshot().records ?? []).find((item) => item.id === "fixture.echo");
    assert.equal(restored?.current?.version, "1.0.0");
    assert.equal(restored?.previous?.version, "2.0.0");
  } finally {
    await fixture.cleanup();
  }
});

test("CP5 红测：MCP 只有显式配置且仅接受 loopback，插件崩溃不抛出到应用层", async () => {
  const fixture = await makeFixture();
  try {
    const manager = new ExtensionManager({
      persistence: new MemoryExtensionStore(),
      packages: new NodeExtensionPackages({ dataRoot: fixture.root }),
      processHost: new ManagedPluginProcessHost({ dataRoot: fixture.root }),
      mcpConnector: async (endpoint) => ({ endpoint, connected: true }),
    });
    await manager.initialize();
    await assert.rejects(() => manager.connectMcp("missing"), /MCP_NOT_CONFIGURED/u);
    await assert.rejects(
      () => manager.configureMcp({ id: "remote", endpoint: "https://example.com/mcp" }),
      /OUTBOUND_NETWORK_BLOCKED/u,
    );
    await manager.configureMcp({ id: "local", endpoint: "http://127.0.0.1:43111/mcp" });
    assert.deepEqual(await manager.connectMcp("local"), { endpoint: "http://127.0.0.1:43111/mcp", connected: true });
    const staged = await manager.stage({ source: "local", location: fixture.packageRoot });
    await manager.install(staged.stagingId);
    await manager.trust("fixture.echo", "1.0.0");
    await manager.setEnabled("fixture.echo", true);
    const record = (manager.snapshot().records ?? []).find((item) => item.id === "fixture.echo")!;
    const crash = await manager.execute("fixture.echo", { crash: true }, manager.beginRunSnapshot(), {
      entryOverride: join(fixture.root, "does-not-exist.cjs"),
    });
    assert.equal(crash.ok, false);
    assert.equal((manager.snapshot().records ?? []).find((item) => item.id === record.id)?.status, "failed");
  } finally {
    await fixture.cleanup();
  }
});

test("loopback MCP tools are projected into the host ToolRegistry and revoked on disconnect", async () => {
  const fixture = await makeFixture();
  try {
    const registry = new ToolRegistry();
    const manager = new ExtensionManager({
      persistence: new MemoryExtensionStore(),
      packages: new NodeExtensionPackages({ dataRoot: fixture.root }),
      processHost: new ManagedPluginProcessHost({ dataRoot: fixture.root }),
      toolRegistry: registry,
      mcpConnector: async () => ({
        protocolVersion: "2024-11-05",
        tools: [{ name: "fixture.lookup", description: "本地 MCP fixture", inputSchema: { type: "object", additionalProperties: true } }],
        callTool: async (name: string, args: unknown) => ({ name, args, ok: true }),
      }),
    });
    await manager.initialize();
    await manager.configureMcp({ id: "fixture", endpoint: "http://127.0.0.1:43111/mcp" });
    await manager.connectMcp("fixture");
    const name = "mcp.fixture.fixture.lookup";
    assert.equal(registry.has(name), true);
    const result = await registry.get(name).execute({
      id: "mcp-call",
      name,
      summary: "fixture",
      readOnly: false,
      scope: "computer",
      input: { query: "ok" },
    }, { sessionId: "s", runId: "r", signal: new AbortController().signal });
    assert.equal(result.isError, false);
    assert.match(result.text, /fixture\.lookup/u);
    assert.equal(await manager.disconnectMcp("fixture"), true);
    assert.equal(registry.has(name), false);
    await manager.refreshMcp("fixture");
    assert.equal(registry.has(name), true);
  } finally {
    await fixture.cleanup();
  }
});

test("v13 受管插件工具投影进入 Provider schema，并按 run 版本冻结执行", async () => {
  const fixture = await makeFixture();
  try {
    const manager = new ExtensionManager({
      persistence: new MemoryExtensionStore(),
      packages: new NodeExtensionPackages({ dataRoot: fixture.root }),
      processHost: new ManagedPluginProcessHost({ dataRoot: fixture.root }),
    });
    await manager.initialize();
    const staged = await manager.stage({ source: "local", location: fixture.packageRoot });
    await manager.install(staged.stagingId);
    const registry = new ToolRegistry();
    manager.syncToolRegistry(registry);
    assert.equal(registry.descriptors().some((tool) => tool.name === "fixture.echo"), false);
    await manager.trust("fixture.echo", "1.0.0");
    await manager.setEnabled("fixture.echo", true);
    manager.syncToolRegistry(registry);
    const descriptor = registry.descriptors().find((tool) => tool.name === "fixture.echo");
    assert.ok(descriptor);
    assert.equal(descriptor.readOnly, false);
    assert.equal(descriptor.permission, "approval-required");
    const frozen = manager.beginRunSnapshot();
    const allowed = await registry.get("fixture.echo").execute({
      id: "plugin-call-1",
      name: "fixture.echo",
      summary: "受管插件测试",
      readOnly: false,
      scope: "computer",
      input: { text: "投影成功" },
    }, {
      sessionId: "session-a",
      runId: "run-a",
      extensionSnapshot: frozen,
      signal: new AbortController().signal,
    });
    assert.equal(allowed.isError, false);
    assert.match(allowed.text, /投影成功/u);

    await manager.setEnabled("fixture.echo", false);
    manager.syncToolRegistry(registry);
    assert.equal(registry.has("fixture.echo"), true, "在途 run 仍需要稳定 wrapper");
    assert.equal(registry.descriptorsForRun(frozen).some((tool) => tool.name === "fixture.echo"), true);
    const nextSnapshot = manager.beginRunSnapshot();
    assert.equal(registry.descriptorsForRun(nextSnapshot).some((tool) => tool.name === "fixture.echo"), false);
    const oldRun = await registry.get("fixture.echo").execute({
      id: "plugin-call-2",
      name: "fixture.echo",
      summary: "旧 run",
      readOnly: false,
      scope: "computer",
      input: { text: "旧版本仍按冻结快照" },
    }, {
      sessionId: "session-a",
      runId: "run-a",
      extensionSnapshot: frozen,
      signal: new AbortController().signal,
    });
    assert.equal(oldRun.isError, false);
    const nextRun = await registry.get("fixture.echo").execute({
      id: "plugin-call-3",
      name: "fixture.echo",
      summary: "新 run",
      readOnly: false,
      scope: "computer",
      input: { text: "不应执行" },
    }, {
      sessionId: "session-a",
      runId: "run-b",
      extensionSnapshot: nextSnapshot,
      signal: new AbortController().signal,
    });
    assert.equal(nextRun.isError, true);
    assert.match(nextRun.text, /未执行/u);
  } finally {
    await fixture.cleanup();
  }
});

test("invalid staged copies are removed and trusted skills use the entry declared by their installed version", async () => {
  const fixture = await makeFixture();
  try {
    const packages = new NodeExtensionPackages({dataRoot: fixture.root});
    const manifest = {manifestVersion: 1, id: "math.practice", name: "数学练习", source: "local",
      version: "1", kind: "skill", capabilities: [], entry: "guide/lesson.md"};
    await writeFile(join(fixture.packageRoot, "extension.json"), JSON.stringify(manifest));
    await assert.rejects(packages.stage({source: "local", location: fixture.packageRoot}));
    assert.deepEqual(await readdir(join(fixture.root, "extensions/staging")), []);
    await mkdir(join(fixture.packageRoot, "guide"));
    await writeFile(join(fixture.packageRoot, manifest.entry), "核对端点");
    const persistence = new MemoryExtensionStore();
    const options = {packages, persistence, processHost: new ManagedPluginProcessHost({dataRoot:fixture.root})};
    const manager = new ExtensionManager(options);
    await manager.initialize();
    const staged = await manager.stage({source:"local", location:fixture.packageRoot});
    await manager.install(staged.stagingId);
    await manager.trust(manifest.id, manifest.version);
    await manager.setEnabled(manifest.id, true);
    const restored = new ExtensionManager(options);
    await restored.initialize();
    assert.equal(restored.listSkillMetadata()[0].packagePath, join(staged.packagePath, manifest.entry));
    assert.equal((await restored.loadSkill(manifest.id)).body, "核对端点");
  } finally { await fixture.cleanup(); }
});

test("failed installation preserves the staged package and parallel writers retain each other's records", async t => {
  const fixture = await makeFixture();
  const persistence = new MemoryExtensionStore();
  const packages = new NodeExtensionPackages({dataRoot: fixture.root});
  const options = {packages, persistence, processHost: new ManagedPluginProcessHost({dataRoot:fixture.root})};
  const left = new ExtensionManager(options), right = new ExtensionManager(options);
  try {
    await Promise.all([left.initialize(), right.initialize()]);
    const stage = await left.stage({source: "local", location: fixture.packageRoot});
    const failed = t.mock.method(persistence, "updateExtensionMetadata", async () => { throw new Error("fixture storage busy"); });
    await assert.rejects(left.install(stage.stagingId), /storage busy/);
    assert.equal(left.snapshot().records?.length, 0);
    assert.equal(left.snapshot().staged?.[0]?.stagingId, stage.stagingId);
    failed.mock.restore();
    const newStage = await right.stage({source:"local", location:fixture.packageRoot, versionOverride:"2.0.0"});
    const first = await left.install(stage.stagingId);
    await Promise.all([left.trust(first.id, first.current!.version), right.configureMcp({id:"toolbox",endpoint:"http://127.0.0.1:1"})]);
    const saved = await persistence.loadExtensionMetadata();
    assert.equal(saved.records?.[0].trust, "trusted");
    assert.equal(saved.staged?.[0].stagingId, newStage.stagingId);
    assert.equal(saved.mcpConnections?.[0].id, "toolbox");
  } finally { await left.dispose(); await right.dispose(); await fixture.cleanup(); }
});

test("late execution receipts belong to their installed version and concurrent successes count once each", async () => {
  const fixture = await makeFixture();
  const pending: Array<(result: {ok: true; value: string} | {ok: false; error: string}) => void> = [];
  const manager = new ExtensionManager({packages: new NodeExtensionPackages({dataRoot:fixture.root}), persistence: new MemoryExtensionStore(),
    processHost: {invoke: () => new Promise(resolve => pending.push(resolve)), dispose: async () => {}}});
  try {
    await manager.initialize();
    const original = await manager.stage({source:"local", location:fixture.packageRoot});
    const id = original.manifest.id;
    await manager.install(original.stagingId); await manager.trust(id, original.manifest.version); await manager.setEnabled(id, true);
    const oldRun = manager.execute(id, {});
    const next = await manager.stage({source:"local", location:fixture.packageRoot, versionOverride:"2.0.0"});
    await manager.requestUpdate(id, next.stagingId); await manager.confirmUpdate(id);
    pending.shift()!({ok:false, error:"old version failed"});
    assert.equal((await oldRun).ok, false);
    assert.equal(manager.snapshot().records?.[0].status, "installed");
    await manager.trust(id, "2.0.0"); await manager.setEnabled(id, true);
    const runs = [manager.execute(id, {}), manager.execute(id, {})];
    pending.splice(0).forEach(finish => finish({ok:true, value:"done"}));
    assert.deepEqual((await Promise.all(runs)).map(run => run.executionCount), [1, 2]);
  } finally { await manager.dispose(); await fixture.cleanup(); }
});
