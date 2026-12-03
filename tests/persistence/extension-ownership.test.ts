import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SkillCatalog } from "../../src/features/skills/skill-catalog";
import { ExtensionManager } from "../../src/features/extensions/extension-manager";
import { NodeExtensionPackages } from "../../src/platform/filesystem/node-extension-packages";
import { FileStore } from "../../src/platform/persistence/file-store";
import { SQLiteStore } from "../../src/platform/persistence/sqlite-store";

for (const Store of [SQLiteStore, FileStore]) {
  test(`${Store.name} retains independent session skill choices and MCP inventory across concurrent updates`, async () => {
    const residue = join(process.cwd(), "codex", "运行残留");
    await mkdir(residue, { recursive: true });
    const root = await mkdtemp(join(residue, "extension-ownership-"));
    const store = new Store(root);
    const manager = new ExtensionManager({
      persistence: store, packages: new NodeExtensionPackages({ dataRoot: root }),
      processHost: { invoke: async () => { throw new Error("unexpected process"); }, dispose: async () => {} },
    });
    const skill = { id: "math", source: "built-in" as const, name: "数学", description: "验算", packagePath: "SKILL.md" };
    const source = { listMetadata: async () => [skill], load: async () => ({ ...skill, body: "检查端点" }) };
    const left = new SkillCatalog(source, store, () => false);
    const right = new SkillCatalog(source, store instanceof FileStore ? new FileStore(root) : store, () => false);
    try {
      if (store instanceof SQLiteStore) await store.initialize();
      await Promise.all([manager.initialize(), left.initialize(), right.initialize()]);
      await Promise.all([manager.configureMcp({ id: "fixture", endpoint: "http://127.0.0.1:1" }),
        left.setEnabled("left", "math", true), right.setEnabled("right", "math", true)]);
      const saved = await store.loadExtensionMetadata();
      assert.deepEqual(saved.enabledSkillsBySession, { left: ["math"], right: ["math"] });
      assert.equal(saved.mcpConnections?.[0]?.id, "fixture");
    } finally {
      await manager.dispose();
      if (store instanceof SQLiteStore) await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
