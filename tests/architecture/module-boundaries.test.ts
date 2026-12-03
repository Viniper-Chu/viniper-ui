import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const { architectureMap, runtimeCycles, dependencyViolations } = require(join(process.cwd(), "scripts/architecture-map.mjs")) as {
  architectureMap(): { declared: Record<string, string[]>; runtime: Record<string, string[]>; externalRuntime: Record<string, string[]>; layerViolations: string[] };
  dependencyViolations(file: string, names: string[], runtimeNames: string[]): string[];
  runtimeCycles(graph: Record<string, string[]>): string[][];
};
const map = architectureMap();

test("core is independent of features and platform; features consume ports instead of platform adapters", () => {
  assert.deepEqual(map.layerViolations, []);
});

test("filesystem access belongs to the host across core and every feature domain", () => {
  for (const file of ["src/core/example.ts", "src/features/files/example.ts", "src/features/new-domain/example.ts"]) {
    for (const fs of ["fs", "node:fs", "fs/promises", "node:fs/promises"]) {
      assert.deepEqual(dependencyViolations(file, [fs], [fs]), [`${file} -> ${fs}`]);
    }
    assert.deepEqual(dependencyViolations(file, ["node:path"], ["node:path"]), []);
  }
  assert.deepEqual(dependencyViolations("src/platform/filesystem/adapter.ts", ["node:fs"], ["node:fs"]), []);
});

test("production and tooling modules are free of static runtime dependency cycles", () => {
  assert.deepEqual(runtimeCycles(map.runtime), []);
  assert.deepEqual(runtimeCycles({ a: ["b"], b: ["a"] }), [["a", "b", "a"]]);
});

test("the architecture map follows shipped entry points and their source-owned inputs", () => {
  const ui = "resources/viniper-ui";
  assert.deepEqual(map.runtime["package.json"], [ui + "/desktop/main.js"]);
  assert.deepEqual(map.runtime[ui + "/desktop/package.json"], [ui + "/desktop/main.js"]);
  const entry = map.runtime[ui + "/static/index.html"] ?? [];
  for (const asset of ["v2/app.js", "v2/app.css", "agent-stream.js", "conversation-markdown.js"]) {
    assert.ok(entry.includes(ui + "/static/" + asset), asset);
  }
  assert.ok(map.runtime[ui + "/harness_runtime_bridge.js"].includes("src/platform/bootstrap/create-harness-application.ts"));
  const framing = ui + "/static/sse-framing.js";
  assert.ok(entry.includes(framing));
  assert.ok(map.runtime[ui + "/static/agent-stream.js"].includes(framing));
  assert.ok(map.runtime["src/features/providers/protocols/shared/sse.ts"].includes(framing));
  const vaultFile = ui + "/desktop/encrypted-records.js";
  assert.ok(map.runtime[ui + "/desktop/main.js"].includes(vaultFile));
  assert.ok(map.runtime["src/platform/security/safe-storage-secret-vault.ts"].includes(vaultFile));
  const levels = ui + "/static/reasoning-levels.json";
  assert.ok(map.runtime["src/core/reasoning-levels.ts"].includes(levels));
  assert.ok(map.runtime[ui + "/static/v2/effort.js"].includes(levels));
  assert.ok(map.runtime[ui + "/desktop/main.js"].includes(ui + "/desktop/preload.js"));
  assert.ok(map.runtime["scripts/run-cli.mjs"].includes("src/platform/cli/main.ts"));
  assert.ok(map.externalRuntime["src/platform/persistence/sqlite-store.ts"].includes("node:sqlite"));
});

test("shipped Electron shell has a single owner and every production module is reachable or an explicit adapter seam", () => {
  const desktopTsModules = Object.keys(map.declared).filter(file => file.startsWith("src/platform/desktop/"));
  assert.deepEqual(desktopTsModules, ["src/platform/desktop/desktop-application.ts"]);
  for (const [file, externals] of Object.entries(map.externalRuntime)) {
    if (file.startsWith("src/") && externals.includes("electron")) {
      assert.ok(
        file === "src/platform/security/safe-storage-secret-vault.ts" ||
          file === "src/platform/notifications/electron-notification-adapter.ts",
        `unexpected Electron runtime coupling in ${file}`,
      );
    }
  }

  const entrypoints = [
    "package.json",
    "resources/viniper-ui/desktop/package.json",
    "resources/viniper-ui/static/index.html",
    "resources/viniper-ui/server.py",
    "resources/viniper-ui/harness_runtime_bridge.js",
    "scripts/run-cli.mjs",
    // Documented standalone host hooks and injectable platform/contract seams:
    "resources/viniper-ui/agent_host_bridge.py",
    "resources/viniper-ui/posix_runtime.py",
    "src/platform/security/safe-storage-secret-vault.ts",
    "src/platform/notifications/electron-notification-adapter.ts",
    "src/features/composition/managed-hooks.ts",
    "src/features/providers/provider-profile-serializer.ts",
  ];
  const reachable = new Set<string>();
  const queue = [...entrypoints];
  while (queue.length) {
    const current = queue.pop()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    for (const next of map.declared[current] ?? []) {
      if (!reachable.has(next)) queue.push(next);
    }
  }
  const orphans = Object.keys(map.declared).filter(file =>
    (file.startsWith("src/") || file.startsWith("resources/viniper-ui/")) &&
    /\.(?:[cm]?js|ts|py)$/u.test(file) &&
    !file.endsWith(".d.ts") &&
    !file.endsWith(".test.js") &&
    !reachable.has(file),
  );
  assert.deepEqual(orphans, []);
});

test("in-memory JSON snapshot serialization has one owner", () => {
  const violations: string[] = [];
  function callsJson(node: ts.Node, method: string): node is ts.CallExpression {
    return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "JSON" &&
      node.expression.name.text === method && node.arguments.length === 1;
  }
  for (const file of Object.keys(map.runtime)) {
    if (!file.startsWith("src/") || !file.endsWith(".ts") || file === "src/core/json-snapshot.ts") continue;
    const source = readFileSync(file, "utf8");
    if (!source.includes("JSON")) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      if (callsJson(node, "parse") && callsJson(node.arguments[0], "stringify")) violations.push(file);
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  assert.deepEqual(violations, []);
});

test("architecture command derives runtime edges from current typed source in a clean or stale checkout", async t => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const root = await mkdtemp(join(residue, "architecture-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ["src", "tests", "scripts", "agent-helpers", "resources/viniper-ui", "plugins", "skills"]) {
    await mkdir(join(root, directory), { recursive: true });
  }
  await cp("scripts/python_dependencies.py", join(root, "scripts/python_dependencies.py"));
  await writeFile(join(root, "package.json"), "{}");
  await writeFile(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: { module: "commonjs", target: "es2022", types: [], outDir: "dist" }, include: ["src"],
  }));
  await writeFile(join(root, "src/type.ts"), "export interface Lesson { title: string }");
  await writeFile(join(root, "src/value.ts"), "export const title = '课件';");
  await writeFile(join(root, "src/entry.ts"), "export { Lesson } from './type'; export { title } from './value';");
  function verify() {
    const data = JSON.parse(execFileSync(process.execPath, [join(process.cwd(), "scripts/architecture-map.mjs"), "--json"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }));
    assert.deepEqual(data.declared["src/entry.ts"], ["src/type.ts", "src/value.ts"]);
    assert.deepEqual(data.runtime["src/entry.ts"], ["src/value.ts"]);
  }
  verify();
  await assert.rejects(stat(join(root, "dist")), { code: "ENOENT" });
  await mkdir(join(root, "dist/src"), { recursive: true });
  await writeFile(join(root, "dist/src/entry.js"), "require('./type');");
  verify();
  assert.equal(readFileSync(join(root, "dist/src/entry.js"), "utf8"), "require('./type');");
});
