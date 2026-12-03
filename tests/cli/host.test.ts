import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { defaultCliDataRoot, parseCliHostArguments } from "../../src/platform/cli/main";
import { createHarnessApplication } from "../../src/platform/bootstrap/create-harness-application";
import { openRuntimeConnection } from "../../src/platform/runtime-host/runtime-connection";
import { UnavailableSecretVault } from "../../src/platform/security/unavailable-secret-vault";
import { acquireDataRootLease, DataRootBusyError } from "../../src/platform/persistence/data-root-lease";

test("CLI host extracts an explicit data root without changing the run contract", () => {
  const parsed = parseCliHostArguments([
    "--data-root", "D:\\Agent\\codex\\运行残留\\cli-test",
    "run", "--prompt", "本地任务", "--json",
  ]);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.dataRoot, resolve("D:\\Agent\\codex\\运行残留\\cli-test"));
  assert.deepEqual(parsed.value.invocationArguments, ["run", "--prompt", "本地任务", "--json"]);
  assert.equal(parsed.value.output, "jsonl");
});

test("P1-01 CLI host extracts an explicit project before the Provider run contract", () => {
  const parsed = parseCliHostArguments([
    "--project", "D:\\Agent",
    "run", "--prompt", "读取项目", "--jsonl",
  ]);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const value = parsed.value as typeof parsed.value & { projectRoot: string };
  assert.equal(value.projectRoot, resolve("D:\\Agent"));
  assert.deepEqual(parsed.value.invocationArguments, ["run", "--prompt", "读取项目", "--jsonl"]);
});

test("P1-01 CLI defaults to cwd and accepts equals-form project without forwarding it to the command parser", () => {
  const defaulted = parseCliHostArguments(["--help"]);
  assert.equal(defaulted.ok && defaulted.value.projectRoot, process.cwd());

  const explicit = parseCliHostArguments(["--project=D:\\Agent", "run", "--prompt", "读取项目"]);
  assert.equal(explicit.ok, true);
  if (!explicit.ok) return;
  assert.equal(explicit.value.projectRoot, resolve("D:\\Agent"));
  assert.deepEqual(explicit.value.invocationArguments, ["run", "--prompt", "读取项目"]);

  const duplicate = parseCliHostArguments(["--project=D:\\Agent", "--project", "D:\\Other"]);
  assert.equal(duplicate.ok, false);
});

test("CLI host recognizes explicit plain and JSONL aliases before application startup", () => {
  const plain = parseCliHostArguments(["run", "--prompt", "本地任务", "--plain"]);
  assert.equal(plain.ok && plain.value.output, "plain");
  const jsonl = parseCliHostArguments(["run", "--prompt", "本地任务", "--jsonl"]);
  assert.equal(jsonl.ok && jsonl.value.output, "jsonl");
});

test("CLI host restores output flags that npm exposes through npm_config variables", () => {
  const plain = parseCliHostArguments([], { npm_config_plain: "true" });
  assert.equal(plain.ok && plain.value.output, "plain");
  assert.deepEqual(plain.ok && plain.value.invocationArguments, ["--plain"]);
  const jsonl = parseCliHostArguments(["run", "--prompt", "任务"], { npm_config_jsonl: "true" });
  assert.equal(jsonl.ok && jsonl.value.output, "jsonl");
  assert.deepEqual(jsonl.ok && jsonl.value.invocationArguments, ["run", "--prompt", "任务", "--jsonl"]);
});

test("CLI honors the npm_config_data_root channel used by an equals-form npm argument", () => {
  assert.equal(
    defaultCliDataRoot({ npm_config_data_root: "D:\\Agent\\codex\\运行残留\\npm-root" }, "win32"),
    resolve("D:\\Agent\\codex\\运行残留\\npm-root"),
  );
});

test("data-root lease rejects a second active writer and permits reuse after release", async () => {
  const outputRoot = resolve(process.cwd(), "codex", "工作输出", "cli-preview");
  await mkdir(outputRoot, { recursive: true });
  const dataRoot = await mkdtemp(join(outputRoot, "lease-"));
  const first = await acquireDataRootLease(dataRoot, "桌面端测试");
  try {
    await assert.rejects(
      () => acquireDataRootLease(dataRoot, "CLI 测试"),
      (error: unknown) => error instanceof DataRootBusyError && /拒绝/u.test(error.message),
    );
  } finally {
    await first.release();
  }
  const second = await acquireDataRootLease(dataRoot, "CLI 测试");
  await second.release();
  await rm(dataRoot, { recursive: true, force: true });
});

test("an incomplete or unrecognized legacy record cannot be removed by a competing writer", async () => {
  const root = await mkdtemp(join(tmpdir(), "partial-lease-"));
  const marker = join(root, ".agent-harness-write-lock.json");
  try {
    for (const record of ['{"pid":', JSON.stringify({owner: "legacy", pid: -1})]) {
      await writeFile(marker, record);
      await assert.rejects(async () => {
        const lease = await acquireDataRootLease(root, "contender");
        await lease.release();
      }, DataRootBusyError);
      assert.equal(await readFile(marker, "utf8"), record);
    }
    await writeFile(marker, JSON.stringify({pid: process.pid, owner: "legacy"}));
    await assert.rejects(acquireDataRootLease(root, "contender"), (error: unknown) =>
      error instanceof DataRootBusyError && error.activeOwner === "legacy");
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("a failed lease release can be retried and concurrent release calls share completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "retry-lease-"));
  const marker = join(root, ".agent-harness-write-lock.json");
  try {
    const connection = await openRuntimeConnection(root, "first", async () => {
      const bundle = await createHarnessApplication({dataRoot: root, workingDirectory: root, assetsRoot: process.cwd(),
        secretVault: new UnavailableSecretVault()});
      return bundle.application;
    });
    await rename(marker, marker + ".held");
    await mkdir(marker);
    await assert.rejects(connection.dispose());
    await rm(marker, {recursive: true});
    await rename(marker + ".held", marker);
    await Promise.all([connection.dispose(), connection.dispose()]);
    const next = await acquireDataRootLease(root, "next");
    await next.release();
  } finally { await rm(root, {recursive: true, force: true}); }
});
