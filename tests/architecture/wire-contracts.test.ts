import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const uiRoot = join(process.cwd(), "resources/viniper-ui");

function collectFiles(directory: string, suffix: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "vendor", "release", "__pycache__", "harness-runtime"].includes(entry.name)) return [];
      return collectFiles(full, suffix);
    }
    return entry.name.endsWith(suffix) && !entry.name.endsWith(".test.js") ? [full] : [];
  });
}

test("desktop preload and main IPC channels form a strict bijection without plaintext secret reads", () => {
  const preload = readFileSync(join(uiRoot, "desktop/preload.js"), "utf8");
  const main = readFileSync(join(uiRoot, "desktop/main.js"), "utf8");
  const invoked = [...preload.matchAll(/ipcRenderer\.invoke\(\s*["']([^"']+)["']/gu)].map((m) => m[1]).sort();
  const handled = [...main.matchAll(/ipcMain\.handle\(\s*["']([^"']+)["']/gu)].map((m) => m[1]).sort();
  assert.ok(invoked.length >= 9);
  assert.deepEqual(invoked, handled);
  for (const channel of invoked) {
    assert.doesNotMatch(channel, /read.*secret|get.*secret/iu);
  }
});

test("renderer and desktop /api calls resolve to live FastAPI routes and retired v1 endpoints stay absent", () => {
  const serverSource = readFileSync(join(uiRoot, "server.py"), "utf8");
  const serverRoutes = [...serverSource.matchAll(/@app\.(?:get|post|put|patch|delete)\(\s*["']([^"']+)["']\s*\)/gu)].map((m) => m[1]);
  const routePatterns = serverRoutes.map((route) => {
    const pattern = route
      .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
      .replace(/\\\{[^/\\]+:path\\\}/gu, ".+")
      .replace(/\\\{[^/\\]+\\\}/gu, "[^/?]+");
    return new RegExp(`^${pattern}$`, "u");
  });

  const retiredRoutes = [
    "/api/provider/test",
    "/api/capabilities",
    "/api/configuration-matrix",
    "/api/harness/snapshot",
    "/api/harness/action",
    "/api/filesystem/roots",
    "/api/filesystem/children",
    "/api/filesystem/folders",
    "/api/desktop/shortcut",
    "/api/collaboration/{session_id}",
    "/api/compress/{session_id}",
  ];
  for (const retired of retiredRoutes) {
    assert.ok(!serverRoutes.includes(retired), `retired route reappeared: ${retired}`);
  }

  const clientFiles = [
    ...collectFiles(join(uiRoot, "static"), ".js"),
    ...collectFiles(join(uiRoot, "desktop"), ".js"),
  ];
  const sampleUrls = new Set<string>();
  for (const file of clientFiles) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(["'`])(\/api\/[^"'`\s]+)\1/gu)) {
      const raw = match[2];
      // Expand catalog/task kind unions into concrete route samples.
      const candidates = raw.includes('${goal ? "goals" : "schedules"}')
        ? [
            raw.replace('${goal ? "goals" : "schedules"}', "goals"),
            raw.replace('${goal ? "goals" : "schedules"}', "schedules"),
          ]
        : raw.includes("${kind}")
          ? ["skills", "plugins", "goals", "schedules"].map((kind) => raw.replace("${kind}", kind))
          : [raw];
      for (const candidate of candidates) {
        let normalized = candidate.replace(/\$\{[^}]+\}/gu, "sample-id").split("?", 1)[0];
        if (normalized.endsWith("/")) normalized += "sample-id";
        sampleUrls.add(normalized);
      }
    }
  }
  assert.ok(sampleUrls.size >= 18);
  const unmatched = [...sampleUrls].filter((url) => !routePatterns.some((regex) => regex.test(url)));
  assert.deepEqual(unmatched, []);
});

test("Python host control operations and harness.operation targets match harness_runtime_bridge.js", () => {
  const bridgeSource = readFileSync(join(uiRoot, "harness_runtime_bridge.js"), "utf8");
  const bridgeOps = new Set<string>([
    ...[...bridgeSource.matchAll(/command\.op\s*===\s*["']([^"']+)["']/gu)].map((m) => m[1]),
  ]);
  const bridgeTargets = [...bridgeSource.matchAll(/target\s*===\s*["']([^"']+)["']/gu)].map((m) => m[1]).sort();

  const pythonFiles = collectFiles(uiRoot, ".py");
  const pythonControlOps = new Set<string>();
  const pythonTargets = new Set<string>();
  for (const file of pythonFiles) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\.(?:control|confirm)\(\s*["']([^"']+)["']/gu)) {
      pythonControlOps.add(match[1]);
    }
    for (const match of source.matchAll(/target\s*=\s*["']([^"']+)["']/gu)) {
      pythonTargets.add(match[1]);
    }
  }

  const missingOps = [...pythonControlOps].filter((op) => !bridgeOps.has(op)).sort();
  assert.deepEqual(missingOps, []);
  assert.deepEqual([...pythonTargets].sort(), bridgeTargets);
});
