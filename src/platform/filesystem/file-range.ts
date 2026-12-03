import type { FileHandle } from "node:fs/promises";

/** Read only this byte interval; regular file reads can legally be short before EOF. */
export async function readFileRange(file: FileHandle, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(data, filled, length - filled, offset + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return data.subarray(0, filled);
}
