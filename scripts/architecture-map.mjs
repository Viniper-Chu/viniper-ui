import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { sharedRuntimeAssets } from "./lib/shared-runtime-assets.mjs";

const roots = ["src", "tests", "scripts", "agent-helpers", "resources/viniper-ui", "plugins", "skills"];
const script = /\.(?:[cm]?js|ts)$/u;

function importNames(source) {
  return ts.preProcessFile(source, true, true).importedFiles.map(item => item.fileName);
}

function typeScriptRuntimeImports() {
  const config = ts.getParsedCommandLineOfConfigFile(resolve("tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
  });
  if (config.errors.length) throw new Error(ts.formatDiagnostics(config.errors, {
    getCurrentDirectory: ts.sys.getCurrentDirectory, getCanonicalFileName: name => name, getNewLine: () => "\n",
  }));
  const program = ts.createProgram(config.fileNames, config.options);
  const imports = new Map();
  program.emit(undefined, (name, code, _bom, _error, sources) => {
    if (name.endsWith(".js") && sources?.length === 1) imports.set(resolve(sources[0].fileName), importNames(code));
  });
  return imports;
}

function targets(file, names, known) {
  const result = new Set();
  for (const name of names) {
    if (!name.startsWith(".") && !name.startsWith("/static/")) continue;
    const path = name.split(/[?#]/u, 1)[0];
    let base = path.startsWith("/static/") ? "resources/viniper-ui" + path : posix.join(posix.dirname(file), path);
    // Both stage layouts come from the same checked-in sources.
    base = base.replace(/^(?:resources\/viniper-ui\/harness-runtime\/)?dist\/src\//u, "src/");
    base = sharedRuntimeAssets[base] ?? base;
    const target = [base, base + ".ts", base + "/index.ts", base + ".js", base + "/index.js", base.replace(/\.js$/u, ".ts")].find(id => known.has(id));
    if (target) result.add(target);
  }
  return [...result].sort();
}

export function dependencyViolations(file, names, runtimeNames) {
  const violations = [];
  for (const name of names.filter(name => name.startsWith("."))) {
    const target = posix.join(posix.dirname(file), name);
    if ((file.startsWith("src/core/") && !target.startsWith("src/core/")) ||
        (file.startsWith("src/features/") && !/^src\/(?:core|features)\//u.test(target))) {
      violations.push(`${file} -> ${name}`);
    }
  }
  if (file.startsWith("src/core/") || file.startsWith("src/features/")) {
    for (const name of new Set(runtimeNames)) {
      if (/^(?:node:)?fs(?:\/promises)?$/u.test(name)) violations.push(`${file} -> ${name}`);
    }
  }
  return violations;
}

export function architectureMap() {
  const excluded = new Set(["node_modules", "__pycache__", "dist", "release", "harness-runtime"]);
  function scan(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const file = posix.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (excluded.has(entry.name) || file === "resources/viniper-ui/static/vendor") return [];
        return scan(file);
      }
      return /\.(?:[cm]?js|ts|py|css|html|json)$/u.test(file) && entry.name !== "package-lock.json" ? [file] : [];
    });
  }
  const files = ["package.json", ...roots.flatMap(scan)].sort();
  const known = new Set(files);
  const emittedImports = typeScriptRuntimeImports();
  const python = files.filter(file => file.endsWith(".py"));
  const pythonGraph = JSON.parse(execFileSync(process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", "scripts/python_dependencies.py"], { input: JSON.stringify(python), encoding: "utf8" }));
  const declared = {}, runtime = {}, externalRuntime = {}, layerViolations = [];
  for (const file of files) {
    if (file.endsWith(".py")) {
      declared[file] = runtime[file] = pythonGraph[file];
      continue;
    }
    if (file.endsWith(".json")) {
      const desktopManifest = file === "package.json" || file === "resources/viniper-ui/desktop/package.json";
      const main = desktopManifest && JSON.parse(readFileSync(file, "utf8")).main;
      declared[file] = runtime[file] = main ? targets(file, ["./" + main], known) : [];
      continue;
    }
    const source = readFileSync(file, "utf8");
    if (!script.test(file)) {
      const pattern = file.endsWith(".html")
        ? /<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["']/giu
        : /@import\s+(?:url\(\s*)?["']([^"']+)["']/gu;
      const names = Array.from(source.matchAll(pattern), match => match[1])
        .filter(name => !/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(name))
        .map(name => name.startsWith("/") || name.startsWith(".") ? name : "./" + name);
      declared[file] = runtime[file] = targets(file, names, known);
      continue;
    }
    const names = importNames(source);
    if (file === "resources/viniper-ui/desktop/main.js" && source.includes("preload.js")) names.push("./preload.js");
    if (file === "scripts/run-cli.mjs" && source.includes('"main.js"')) names.push("../src/platform/cli/main.ts");
    declared[file] = targets(file, names, known);
    let runtimeNames = [...names];
    if (file.endsWith(".ts")) {
      runtimeNames = file.endsWith(".d.ts") ? [] : emittedImports.get(resolve(file));
      if (!runtimeNames) throw new Error(`TypeScript did not emit ${file}; check the architecture roots and tsconfig.json.`);
    }
    runtime[file] = targets(file, runtimeNames, known);
    externalRuntime[file] = [...new Set(runtimeNames.filter(name => !name.startsWith(".") && !name.startsWith("/")))].sort();
    layerViolations.push(...dependencyViolations(file, names, runtimeNames));
  }
  return { declared, runtime, externalRuntime, layerViolations };
}

export function runtimeCycles(graph) {
  const visited = new Set(), stack = new Set(), cycles = [];
  function visit(file) {
    if (stack.has(file)) {
      const path = [...stack];
      cycles.push([...path.slice(path.indexOf(file)), file]);
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    stack.add(file);
    for (const next of graph[file]) visit(next);
    stack.delete(file);
  }
  for (const file of Object.keys(graph)) visit(file);
  return cycles;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const map = architectureMap();
  const cycles = runtimeCycles(map.runtime);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ ...map, cycles }, null, 2));
  } else {
    const count = graph => Object.values(graph).reduce((sum, edges) => sum + edges.length, 0);
    console.log(`${Object.keys(map.runtime).length} modules, ${count(map.declared)} declared edges, ${count(map.runtime)} runtime edges, ${cycles.length} cycles.`);
    for (const issue of [...map.layerViolations, ...cycles.map(path => path.join(" -> "))]) console.error(issue);
  }
  if (map.layerViolations.length || cycles.length) process.exitCode = 1;
}
