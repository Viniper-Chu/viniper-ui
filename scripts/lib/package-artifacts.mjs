import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function safeReset(target, expectedParent) {
  assertDirectChild(target, expectedParent);
  await rm(target, { recursive: true, force: true });
}

export async function safeRemoveFile(target, expectedParent) {
  assertDirectChild(target, expectedParent);
  await rm(target, { force: true });
}

function assertDirectChild(target, expectedParent) {
  if (dirname(resolve(target)) !== resolve(expectedParent) || resolve(target) === resolve(expectedParent)) {
    throw new Error(`拒绝清理非预期路径：${target}`);
  }
}

export function createPortableZip(target, directory, folder, failureMessage) {
  const archive = spawnSync("tar.exe", ["-a", "-c", "-f", target, "-C", directory, folder], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    encoding: "utf8",
    windowsHide: true,
  });
  if (archive.status !== 0) {
    throw new Error(`${failureMessage}：${archive.stderr || archive.stdout || "tar.exe 未提供详情"}`);
  }
}
