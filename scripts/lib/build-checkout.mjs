import { sharedRuntimeAssets } from "./shared-runtime-assets.mjs";
import { copyCompiledHarness } from "../stage-legacy-ui.mjs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { cpSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const root = fileURLToPath(new URL("../../", import.meta.url));
const residue = join(root, "codex", "运行残留", "build");
const next = join(residue, "next");
const previous = join(residue, "previous");
const retired = join(residue, "retired");
const outputs = { dist: join(root, "dist"), "harness-runtime": join(root, "resources", "viniper-ui", "harness-runtime") };
const discard = path => rmSync(path, { recursive: true, force: true });

// Finite build, test and packaging commands own the checkout until their process exits.
// SQLite's operating-system lock is released even when the owner is terminated.
export async function prepareCheckoutOutputs(rebuild = false) {
  mkdirSync(residue, { recursive: true });
  const database = new DatabaseSync(join(residue, "checkout.sqlite"));
  try {
    for (;;) {
      try {
        database.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if (error.errcode !== 5) throw error; // SQLITE_BUSY
        await delay(150);
      }
    }
  } catch (error) {
    database.close();
    throw error;
  }
  process.once("exit", () => database.close());
  recoverPublication();
  if (rebuild) {
    try {
      await buildCheckout();
      publishOutputs();
    } finally {
      recoverPublication();
    }
  }
}

// A backup exists only after its live tree was moved. A marker records an originally absent tree.
function recoverPublication() {
  if (existsSync(previous)) {
    for (const [name, live] of Object.entries(outputs)) {
      const backup = join(previous, name);
      if (lstatSync(backup, { throwIfNoEntry: false })) {
        discard(live);
        renameSync(backup, live);
      } else if (existsSync(backup + ".absent")) discard(live);
    }
    discard(previous);
  }
  discard(retired);
  discard(next);
}

function publishOutputs() {
  mkdirSync(previous);
  for (const [name, live] of Object.entries(outputs)) {
    const backup = join(previous, name);
    if (lstatSync(live, { throwIfNoEntry: false })) renameSync(live, backup);
    else writeFileSync(backup + ".absent", "");
    renameSync(join(next, name), live);
  }
  // One directory rename commits the pair. An interruption before it restores the last good pair.
  renameSync(previous, retired);
}

async function compile(dist) {
  const { default: ts } = await import("typescript");
  const diagnosticsHost = { ...ts.sys, getCanonicalFileName: name => name, getNewLine: () => ts.sys.newLine };
  const check = diagnostics => {
    const errors = diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error);
    if (errors.length) throw new Error(ts.formatDiagnostics(errors, diagnosticsHost));
  };
  const config = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => check([diagnostic]),
  });
  check(config.errors);
  const program = ts.createProgram({ rootNames: config.fileNames, options: config.options, projectReferences: config.projectReferences });
  check(ts.getPreEmitDiagnostics(program));
  // Emit with the configured final paths so relative source-map references survive publication.
  const result = program.emit(undefined, (file, data, bom) => {
    const name = relative(outputs.dist, file);
    if (!name || name === ".." || name.startsWith(".." + sep) || isAbsolute(name)) {
      throw new Error("TypeScript build output lies outside the configured dist directory: " + file);
    }
    const target = join(dist, name);
    mkdirSync(dirname(target), { recursive: true });
    ts.sys.writeFile(target, data, bom);
  });
  check(result.diagnostics);
}

async function buildCheckout() {
  const dist = join(next, "dist");
  const runtime = join(next, "harness-runtime");
  await compile(dist);
  for (const [target, source] of Object.entries(sharedRuntimeAssets)) cpSync(join(root, source), join(dist, target));
  const helperCopy = { recursive: true, filter: (path) => !path.split(/[\\/]/u).includes("__pycache__") && !path.endsWith(".pyc") };
  const terminalVendor = join(root, "resources", "viniper-ui", "static", "vendor");
  mkdirSync(terminalVendor, { recursive: true });
  for (const [source, target] of [
    ["markdown-it/dist/browser/markdown-it.umd.min.js", "markdown-it.js"],
    ["markdown-it/LICENSE", "markdown-it-LICENSE"],
  ]) cpSync(join(root, "node_modules", source), join(terminalVendor, target));
  mkdirSync(join(terminalVendor, "katex"), { recursive: true });
  for (const file of ["katex.min.js", "katex.min.css", "fonts"]) {
    cpSync(join(root, "node_modules", "katex", "dist", file), join(terminalVendor, "katex", file), { recursive: true });
  }
  cpSync(join(root, "node_modules", "katex", "LICENSE"), join(terminalVendor, "katex", "LICENSE"));

  const brandingAssets = join(root, "assets", "branding");
  cpSync(brandingAssets, join(dist, "assets", "branding"), { recursive: true });

  await copyCompiledHarness(next, runtime);
  cpSync(join(root, "skills"), join(runtime, "skills"), { recursive: true });
  cpSync(join(root, "agent-helpers"), join(runtime, "agent-helpers"), helperCopy);
  cpSync(join(root, "plugins"), join(runtime, "plugins"), { recursive: true });
  const runtimeVendor = join(runtime, "vendor");
  mkdirSync(runtimeVendor, { recursive: true });
  cpSync(join(root, "node_modules", "typescript", "lib", "typescript.js"), join(runtimeVendor, "typescript.js"));

  // Keep the desktop connector picker on the same fixed endpoints as the Runtime.
  const { PROVIDER_PROFILES } = createRequire(import.meta.url)(join(dist, "src/features/providers/profiles/index.js"));
  const { cloudEffortGroups } = createRequire(import.meta.url)(join(dist, "src/features/providers/protocols/shared/cloud-effort.js"));
  const services = PROVIDER_PROFILES.filter(p => p.endpoint.mode === "fixed" && p.endpoint.defaultUrl.startsWith("https://")
    && p.auth.length === 1 && p.auth[0].id === "api-key").map(p => ({id:p.id, label:p.label, endpoint:p.endpoint.defaultUrl, effort_groups:cloudEffortGroups[p.id]}));
  writeFileSync(join(runtime, "model-services.json"), JSON.stringify(services));
}
