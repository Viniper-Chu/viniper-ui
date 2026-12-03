import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("an interrupted build owner releases its checkout for an already waiting consumer", { timeout: 12000 }, async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const root = await mkdtemp(join(residue, "build-owner-"));
  const children: ReturnType<typeof fork>[] = [];
  try {
    await copyBuildEntry(root);
    const driver = join(root, "own.mjs");
    await writeFile(driver, `
      import { prepareCheckoutOutputs } from "./scripts/lib/build-checkout.mjs";
      process.on("message", () => process.exit(0));
      process.send("starting");
      await prepareCheckoutOutputs();
      process.send("owned");
    `);
    const start = () => {
      const child = fork(driver, [], { cwd: root, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      children.push(child);
      return child;
    };
    const waitFor = (child: ReturnType<typeof fork>, message: string) => new Promise<void>((resolve, reject) => {
      const received = (value: unknown) => { if (value === message) { detach(); resolve(); } };
      const ended = () => { detach(); reject(new Error("fixture process exited before " + message)); };
      const detach = () => { child.off("message", received); child.off("exit", ended); };
      child.on("message", received); child.once("exit", ended);
    });
    const owner = start();
    await waitFor(owner, "owned");
    const waiting = start();
    const acquired = waitFor(waiting, "owned");
    await waitFor(waiting, "starting");
    const probe = new DatabaseSync(join(root, "codex", "运行残留", "build", "checkout.sqlite"));
    try { assert.throws(() => probe.exec("BEGIN EXCLUSIVE"), { errcode: 5 }); } finally { probe.close(); }
    const ownerExit = once(owner, "exit");
    owner.kill("SIGKILL");
    await ownerExit;
    await acquired;
    const waiterExit = once(waiting, "exit");
    waiting.send("exit");
    assert.equal((await waiterExit)[0], 0);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, "exit"); child.kill("SIGKILL"); await ended;
    }
    await rm(root, { recursive: true, force: true });
  }
});

async function copyBuildEntry(root: string): Promise<void> {
  await mkdir(join(root, "scripts", "lib"), { recursive: true });
  for (const file of ["build.mjs", "lib/build-checkout.mjs", "lib/shared-runtime-assets.mjs", "stage-legacy-ui.mjs"]) {
    await copyFile(join("scripts", file), join(root, "scripts", file));
  }
}

test("compiler and asset failures keep both previous generated trees usable", async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const root = await mkdtemp(join(residue, "build-recovery-"));
  try {
    await copyBuildEntry(root);
    await symlink(join(process.cwd(), "node_modules"), join(root, "node_modules"), "junction");
    const outputs = [join(root, "dist"), join(root, "resources/viniper-ui/harness-runtime")];
    for (const output of outputs) {
      await mkdir(output, { recursive: true });
      await writeFile(join(output, "last-good"), "previous");
    }
    await writeFile(join(root, "tsconfig.json"), JSON.stringify({
      compilerOptions: { outDir: "dist", strict: true, types: [], skipLibCheck: true }, files: ["sample.ts"],
    }));
    for (const code of ["const x: number = 'bad';", "const x: number = 10;"]) {
      await writeFile(join(root, "sample.ts"), code);
      const build = spawnSync(process.execPath, [join(root, "scripts/build.mjs")], { cwd: root, encoding: "utf8", timeout: 25000 });
      assert.ifError(build.error);
      assert.notEqual(build.status, 0, build.stderr);
      for (const output of outputs) assert.equal(await readFile(join(output, "last-good"), "utf8"), "previous");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a consumer recovers interrupted publication before opening either generated tree", async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const root = await mkdtemp(join(residue, "build-publication-"));
  try {
    await copyBuildEntry(root);
    const previous = join(root, "codex/运行残留/build/previous");
    await mkdir(join(previous, "dist"), { recursive: true });
    await writeFile(join(previous, "dist/version"), "old");
    await writeFile(join(previous, "harness-runtime.absent"), "");
    for (const dir of ["dist", "resources/viniper-ui/harness-runtime"]) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, "version"), "incomplete");
    }
    const consumer = spawnSync(process.execPath, ["--input-type=module", "-e",
      "import {prepareCheckoutOutputs} from './scripts/lib/build-checkout.mjs'; await prepareCheckoutOutputs();"],
      { cwd: root, encoding: "utf8", timeout: 6000 });
    assert.equal(consumer.status, 0, consumer.stderr);
    assert.equal(await readFile(join(root, "dist/version"), "utf8"), "old");
    await assert.rejects(stat(join(root, "resources/viniper-ui/harness-runtime")), { code: "ENOENT" });
    await assert.rejects(stat(previous), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
