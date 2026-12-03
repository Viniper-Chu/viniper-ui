import { readFileRange } from "./file-range";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { AgentFiles, DocumentPaths, ImageFiles, TextWindow, TextWindowResult } from "../../features/files/contracts";

export class NodeAgentFiles implements AgentFiles, DocumentPaths, ImageFiles {
  constructor(private readonly recoveryRoot?: string) {}

  async list(path: string, includeHidden: boolean, limit: number) {
    const visible = (await readdir(path, { withFileTypes: true }))
      .filter(entry => includeHidden || !entry.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name, "en"));
    const entries = visible.slice(0, limit).map(entry => ({
      name: entry.name, type: entry.isDirectory() ? "directory" as const : entry.isFile() ? "file" as const : "other" as const,
    }));
    return { entries, truncated: visible.length > limit };
  }

  async readText(path: string, range: TextWindow, signal: AbortSignal): Promise<TextWindowResult | undefined> {
    signal.throwIfAborted();
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("请提供普通文本文件。");
      if (/^\.(pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|zip)$/iu.test(extname(path))) return undefined;
      const stream = file.createReadStream({ encoding: "utf8", signal, autoClose: false });
      try {
        return await textWindow(stream, range);
      } finally {
        stream.destroy();
      }
    } finally {
      await file.close();
    }
  }

  async taskDirectory(current: string | undefined, requested?: string): Promise<string> {
    if (!current) throw new Error("请先选择本次任务的工作目录。");
    const root = await realpath(current);
    const target = requested === undefined ? root : await realpath(resolve(root, requested));
    const part = relative(root, target);
    if (part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part)) throw new Error("输出目录必须在本次任务的工作目录内。");
    if (!(await stat(target)).isDirectory()) throw new Error("输出位置必须是已存在的目录。");
    return target;
  }

  async sourceFile(path: string): Promise<string> {
    const target = await realpath(path);
    if (!(await stat(target)).isFile()) throw new Error("题目源必须是已保存的普通文件。");
    return target;
  }

  async readImageBase64(path: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile()) throw new Error("请提供普通图片文件。");
      if (before.size > 8 * 1024 * 1024) throw new Error("图片超过 8 MiB，请先缩小图片。");
      const bytes = await readFileRange(file, 0, before.size, signal);
      const after = await file.stat();
      if (bytes.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
        throw new Error("图片在读取时已变化，请重新选择。");
      }
      signal.throwIfAborted();
      return bytes.toString("base64");
    } finally {
      await file.close();
    }
  }

  async writeText(path: string, text: string, mode: "create" | "replace"): Promise<boolean> {
    await mkdir(dirname(path), {recursive: true});
    try {
      await writeFile(path, text, { encoding: "utf8", flag: mode === "create" ? "wx" : "w" });
      return true;
    } catch (error) {
      if (mode === "create" && (error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  async editText(path: string, oldText: string, newText: string, expectedMatches: number) {
    const source = await readFile(path, "utf8");
    const parts = oldText ? source.split(oldText) : [source];
    const matches = parts.length - 1;
    if (!oldText || matches !== expectedMatches) return { changed: false, matches };
    await writeFile(path, parts.join(newText), "utf8");
    return { changed: true, matches };
  }

  async move(source: string, target: string): Promise<void> {
    await mkdir(dirname(target), { recursive: true });
    await rename(source, target);
  }

  async recoverableDelete(path: string) {
    if (!this.recoveryRoot) return undefined;
    const receiptId = `file-recovery-${randomUUID()}`;
    const recoveryPath = resolve(this.recoveryRoot, receiptId, basename(path));
    await this.move(path, recoveryPath);
    return { receiptId, recoveryPath };
  }
}

// Offsets count UTF-16 code units, as they do in the persisted tool receipts.
// Scan to EOF for totalLines and binary detection, retaining only the requested window.
async function textWindow(chunks: AsyncIterable<string | Buffer>, range: TextWindow): Promise<TextWindowResult | undefined> {
  let position = 0, line = 1, endsInNewline = false;
  let offset = range.offset, firstLine: number | undefined;
  const pieces: string[] = [];
  let retained = 0;
  for await (const chunk of chunks) {
    const text = chunk.toString();
    if (text.includes("\0")) return undefined;
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline + 1;
      if (firstLine === undefined) {
        if (offset === undefined && line === range.startLine) offset = position + start;
        if (offset !== undefined && offset < position + end) firstLine = line;
      }
      if (firstLine !== undefined && (range.lineCount === undefined || line - firstLine < range.lineCount)
        && retained <= range.maxChars) {
        const from = Math.max(start, offset! - position);
        const piece = text.slice(from, Math.min(end, from + range.maxChars + 1 - retained));
        pieces.push(piece);
        retained += piece.length;
      }
      if (newline >= 0) line++;
      start = end;
    }
    position += text.length;
    endsInNewline = text.endsWith("\n");
  }
  const window = pieces.join("");
  const splitPair = window.length > range.maxChars && /[\uD800-\uDBFF]/u.test(window[range.maxChars - 1]);
  const content = window.slice(0, range.maxChars + Number(splitPair));
  const actualOffset = Math.min(offset ?? position, position);
  const nextOffset = actualOffset + content.length;
  const truncated = nextOffset < position;
  return { content, startLine: firstLine ?? line, totalLines: position ? line - Number(endsInNewline) : 0,
    offset: actualOffset, truncated, ...(truncated ? { nextOffset } : {}) };
}
