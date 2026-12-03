import { lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";

const LOCK_NAME = ".agent-harness-write-lock.json";

export interface DataRootLease {
  readonly dataRoot: string;
  readonly owner: string;
  release(): Promise<void>;
}

export class DataRootBusyError extends Error {
  constructor(readonly dataRoot: string, readonly activeOwner: string) {
    super(`数据目录正在由 ${activeOwner} 使用：${dataRoot}。为避免损坏 Preview 数据，本次启动已拒绝。`);
  }
}

export async function acquireDataRootLease(dataRoot: string, owner: string): Promise<DataRootLease> {
  const normalizedRoot = resolve(dataRoot);
  await mkdir(normalizedRoot, { recursive: true });
  const lockPath = join(normalizedRoot, LOCK_NAME);
  // SQLite is already required by the Runtime. Its OS lock survives pathname changes to the
  // legacy PID record and is released by the kernel on process exit. Never unlink the guard.
  const guardPath = join(normalizedRoot, ".viniper-owner.sqlite");
  const existing = await markerIdentity(guardPath);
  if (existing && !existing.isFile()) throw new DataRootBusyError(normalizedRoot, "无法确认的所有者锁");
  const guard = new DatabaseSync(guardPath, {timeout: 0});
  try { guard.exec("BEGIN IMMEDIATE"); }
  catch (error) {
    guard.close();
    const code = (error as {errcode?: number}).errcode;
    if (code !== undefined && [5, 6].includes(code & 0xff)) {
      const active = await readLock(lockPath, normalizedRoot);
      throw new DataRootBusyError(normalizedRoot, active?.owner || "另一个本地进程");
    }
    throw error;
  }

  let identity: FileIdentity;
  try { identity = await claimLegacyMarker(lockPath, normalizedRoot, owner); }
  catch (error) { guard.close(); throw error; }
  let releasing: Promise<void> | undefined;
  return {
    dataRoot: normalizedRoot, owner,
    release() {
      return releasing ??= removeMarker(lockPath, identity, normalizedRoot)
        .then(() => guard.close())
        .catch(error => { releasing = undefined; throw error; });
    },
  };
}

async function claimLegacyMarker(lockPath: string, normalizedRoot: string, owner: string): Promise<FileIdentity> {
  const record = { pid: process.pid, owner, startedAt: new Date().toISOString() };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let handle;
    try { handle = await open(lockPath, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const active = await readLock(lockPath, normalizedRoot);
      if (!active) continue;
      if (processIsAlive(active.pid)) throw new DataRootBusyError(normalizedRoot, active.owner || `PID ${active.pid}`);
      await removeMarker(lockPath, active.identity, normalizedRoot);
      continue;
    }
    // Keeping a descriptor open does not itself lock a file on supported platforms.
    // Retain its identity so release cannot unlink an unrelated replacement.
    let identity;
    try { identity = await handle.stat({bigint: true}); }
    catch (error) { await handle.close(); throw error; }
    try {
      try { await handle.writeFile(JSON.stringify(record, null, 2), "utf8"); }
      finally { await handle.close(); }
    } catch (error) {
      await removeMarker(lockPath, identity, normalizedRoot);
      throw error;
    }
    return identity;
  }
  throw new DataRootBusyError(normalizedRoot, "另一个本地进程");
}

type FileIdentity = {dev: bigint; ino: bigint};

async function markerIdentity(path: string) {
  try { return await lstat(path, {bigint: true}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function removeMarker(path: string, expected: FileIdentity, root: string): Promise<void> {
  const current = await markerIdentity(path);
  if (!current) return;
  if (!current.isFile() || current.dev !== expected.dev || current.ino !== expected.ino) {
    throw new DataRootBusyError(root, "已更换租约记录的所有者");
  }
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function readLock(path: string, root: string) {
  const identity = await markerIdentity(path);
  if (!identity) return undefined;
  if (!identity.isFile()) throw new DataRootBusyError(root, "无法确认的租约");
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: {pid?: unknown; owner?: unknown} | undefined;
  try { value = JSON.parse(text); } catch { /* A legacy writer may still be filling the record. */ }
  const pid = value?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) {
    throw new DataRootBusyError(root, "身份尚未确认的所有者");
  }
  return {identity, pid, owner: typeof value?.owner === "string" ? value.owner : undefined};
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}
