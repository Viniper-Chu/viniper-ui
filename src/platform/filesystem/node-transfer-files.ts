import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TransferFiles } from "../../core/cp7-contracts";

export class NodeTransferFiles implements TransferFiles {
  private readonly stagingRoot: string;

  constructor(dataRoot: string) {
    this.stagingRoot = join(dataRoot, "transfer", "staging");
  }

  readText(path: string): Promise<string> { return readFile(path, "utf8"); }

  async publishText(path: string, content: string): Promise<void> {
    const parent = dirname(path);
    await mkdir(parent, { recursive: true });
    const temp = join(parent, `.viniper-${randomUUID()}.tmp`);
    const handle = await open(temp, "wx");
    try {
      try {
        await handle.writeFile(content, "utf8");
      } finally {
        await handle.close();
      }
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async stageArchive(sourcePath: string): Promise<{ stagingId: string; path: string }> {
    const stagingId = randomUUID();
    const path = this.stagedPath(stagingId);
    await mkdir(this.stagingRoot, { recursive: true });
    await copyFile(sourcePath, path, constants.COPYFILE_EXCL);
    return { stagingId, path };
  }

  readStaged(stagingId: string): Promise<string> {
    return this.readText(this.stagedPath(stagingId));
  }

  async discardStaged(stagingId: string): Promise<void> {
    await rm(this.stagedPath(stagingId), { force: true });
  }

  private stagedPath(id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/u.test(id)) throw new Error("ARCHIVE_STAGING_ID_INVALID");
    return join(this.stagingRoot, `${id}.vharchive.json`);
  }
}
