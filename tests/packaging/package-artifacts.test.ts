import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const { safeReset, safeRemoveFile } = require(join(process.cwd(), "scripts/lib/package-artifacts.mjs"));

test("package cleanup removes only direct artifacts in the selected output root", async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const root = await mkdtemp(join(residue, "package-cleanup-"));
  try {
    const stage = join(root, "stage"), file = join(stage, "artifact");
    await mkdir(stage);
    await writeFile(file, "retained");
    await assert.rejects(safeReset(root, root), /拒绝清理/u);
    await assert.rejects(safeRemoveFile(file, root), /拒绝清理/u);
    assert.equal(await readFile(file, "utf8"), "retained");
    await safeRemoveFile(file, stage);
    await safeReset(stage, root);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
