import { readFileRange } from "./file-range";
import { mkdir, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ArtifactFiles } from "../../core/artifact-contracts";

export class NodeArtifactFiles implements ArtifactFiles {
  private readonly root: string;

  constructor(dataRoot: string) {
    this.root = resolve(dataRoot);
  }

  async writeText(relativePath: string, text: string): Promise<void> {
    const path = resolve(this.root, relativePath);
    const parts = relativeFile(this.root, path).split(sep);
    const root = await realpath(this.root);
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      const directory = join(parent, part);
      try {
        await mkdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      parent = await realpath(directory);
      relativeFile(root, parent);
    }
    await writeFile(join(parent, basename(path)), text, { encoding: "utf8", flag: "wx" });
  }

  async inspectFile(absolutePath: string): Promise<{ relativePath: string; sizeBytes: number }> {
    const path = resolve(absolutePath);
    const relativePath = relativeFile(this.root, path).split(sep).join("/");
    const info = await stat(await this.existingFile(path));
    if (!info.isFile()) throw new Error("受管产物必须是普通文件。");
    return { relativePath, sizeBytes: info.size };
  }

  async readRange(relativePath: string, offset: number, length: number): Promise<Uint8Array> {
    const path = resolve(this.root, relativePath);
    relativeFile(this.root, path);
    const file = await open(await this.existingFile(path), "r");
    try {
      const buffer = await readFileRange(file, offset, length);
      if (buffer.length !== length) throw new Error("受管产物比登记时短，无法完成本次续读。");
      return buffer;
    } finally {
      await file.close();
    }
  }

  async remove(relativePath: string): Promise<void> {
    const path = resolve(this.root, relativePath);
    relativeFile(this.root, path);
    try {
      const parent = await realpath(dirname(path));
      const candidate = join(parent, basename(path));
      relativeFile(await realpath(this.root), candidate);
      await rm(candidate, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async existingFile(path: string): Promise<string> {
    const target = await realpath(path);
    relativeFile(await realpath(this.root), target);
    return target;
  }
}

function relativeFile(root: string, path: string): string {
  const part = relative(root, path);
  if (!part || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part)) throw new Error("受管产物路径越界。");
  return part;
}
