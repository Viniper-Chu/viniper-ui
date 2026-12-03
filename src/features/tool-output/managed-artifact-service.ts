import { SerialOperations } from "../../core/serial-operations";
import { errorMessage } from "../../core/runtime-error-contracts";
import { ArtifactFiles, ArtifactReadInput, ArtifactReadResult, ArtifactSnapshot, ArtifactWriteInput, ManagedArtifactRecord } from "../../core/artifact-contracts";
import { ArtifactFileRegistrar, ArtifactPersistence } from "../../core/ports";
import { newId } from "../../core/ids";

const DEFAULT_RETENTION = "never" as const;
const DEFAULT_RANGE_BYTES = 8_192;
const MAX_RANGE_BYTES = 65_536;

export type ArtifactWriteResult =
  | { ok: true; record: ManagedArtifactRecord }
  | { ok: false; error: { code: "ARTIFACT_WRITE_FAILED"; message: string } };

export class ManagedArtifactService implements ArtifactFileRegistrar {
  private readonly records = new Map<string, ManagedArtifactRecord>();
  private initialized = false;
  private readonly referenceEdits = new SerialOperations();

  constructor(private readonly options: {
    files: ArtifactFiles;
    persistence: ArtifactPersistence;
    now?: () => number;
  }) {}

  initialize(): Promise<void> {
    return this.referenceEdits.run(async () => {
      if (this.initialized) return;
      for (const record of await this.options.persistence.loadArtifacts()) this.records.set(record.id, structuredClone(record));
      this.initialized = true;
    });
  }

  snapshot(): ArtifactSnapshot {
    return { records: this.list() };
  }

  writeText(input: ArtifactWriteInput): Promise<ArtifactWriteResult> {
    return this.referenceEdits.run(async () => {
      const id = newId("artifact");
      const relativePath = `artifacts/${input.runId}/${id}.txt`;
      const record: ManagedArtifactRecord = {
        id,
        sessionId: input.sessionId,
        runId: input.runId,
        kind: input.kind,
        relativePath,
        state: "incomplete",
        sizeBytes: Buffer.byteLength(input.text, "utf8"),
        createdAt: this.options.now?.() ?? Date.now(),
        regenerable: input.regenerable,
        retention: input.retention ?? DEFAULT_RETENTION,
        ...(input.mediaType ? { mediaType: input.mediaType } : {}),
      };
      try {
        if (!input.runId || input.runId === "." || input.runId === ".." || /[/\\]/u.test(input.runId)) {
          throw new Error("产物运行 ID 无效。");
        }
        await this.commit(record);
        await this.options.files.writeText(relativePath, input.text);
        const complete = { ...record, state: "complete" as const };
        await this.commit(complete);
        return { ok: true, record: structuredClone(complete) };
      } catch (error) {
        const message = errorMessage(error);
        if (this.records.has(id)) {
          try { await this.commit({ ...record, incompleteReason: message }); }
          catch { /* The durable incomplete record still identifies the output. */ }
        }
        return { ok: false, error: { code: "ARTIFACT_WRITE_FAILED", message: `受管产物写入失败：${message}` } };
      }
    });
  }

  async captureToolResult(input: {
    sessionId: string;
    runId: string;
    toolName: string;
    text: string;
    isError: boolean;
  }): Promise<ArtifactWriteResult> {
    return this.writeText({
      sessionId: input.sessionId,
      runId: input.runId,
      kind: input.toolName.startsWith("terminal.") ? "terminal-output" : input.toolName === "project.diff" ? "project-diff" : "tool-output",
      text: input.text,
      // Full tool output is a formal run artifact.  It is never an automatic-retention
      // candidate; separately registered regenerable review material may opt into 7/30/90d.
      regenerable: false,
      retention: "never",
      mediaType: input.isError ? "application/problem+json" : "application/json",
    });
  }

  registerExistingFile(input: Parameters<ArtifactFileRegistrar["registerExistingFile"]>[0]): Promise<ManagedArtifactRecord> {
    return this.referenceEdits.run(async () => {
      const file = await this.options.files.inspectFile(input.absolutePath);
      const record: ManagedArtifactRecord = {
        id: newId("artifact"),
        sessionId: input.sessionId,
        runId: input.runId,
        kind: input.kind,
        ...file,
        state: "complete",
        createdAt: this.options.now?.() ?? Date.now(),
        regenerable: false,
        retention: input.retention ?? "never",
        mediaType: "text/plain",
      };
      await this.commit(record);
      return structuredClone(record);
    });
  }

  read(input: ArtifactReadInput): Promise<ArtifactReadResult> {
    return this.textRange(input, "exact");
  }

  private async textRange(input: ArtifactReadInput, edge: "exact" | "head" | "tail"): Promise<ArtifactReadResult> {
    const record = this.records.get(input.artifactId);
    if (!record) return failure("ARTIFACT_NOT_FOUND", "未找到该受管产物引用。");
    if (record.runId !== input.runId) return failure("ARTIFACT_NOT_OWNED", "该产物不属于本次 run；未读取文件。");
    if (record.state !== "complete") return failure("ARTIFACT_INCOMPLETE", "该产物尚未完整写入，不能读取。");
    const offset = input.offset ?? 0;
    const maxBytes = input.maxBytes ?? DEFAULT_RANGE_BYTES;
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_RANGE_BYTES || offset > record.sizeBytes) {
      return failure("ARTIFACT_RANGE_INVALID", "产物续读范围无效。");
    }
    const length = Math.min(maxBytes, record.sizeBytes - offset);
    try {
      const bytes = await this.options.files.readRange(record.relativePath, offset, length);
      const nextOffset = offset + length < record.sizeBytes ? offset + length : null;
      let start = 0;
      if (edge === "tail" && offset > 0) {
        while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
      }
      // A clipped preview may start/end inside a UTF-8 character. Exact API reads retain their byte semantics.
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start), {
        stream: edge === "head" && nextOffset !== null,
      });
      return {
        ok: true, artifactId: record.id, offset, bytes: length, totalBytes: record.sizeBytes,
        text, nextOffset, truncated: nextOffset !== null, complete: nextOffset === null,
      };
    } catch (error) {
      return failure("ARTIFACT_READ_FAILED", `受管产物读取失败：${errorMessage(error)}`);
    }
  }

  async modelProjection(record: ManagedArtifactRecord): Promise<string> {
    if (record.state !== "complete") return `[artifact ${record.id} incomplete]`;
    const query = { artifactId: record.id, runId: record.runId };
    const budget = record.sizeBytes <= 2 * DEFAULT_RANGE_BYTES ? 2 * DEFAULT_RANGE_BYTES : DEFAULT_RANGE_BYTES;
    const head = await this.textRange({ ...query, maxBytes: budget }, "head");
    if (!head.ok) return `[artifact ${record.id} unavailable: ${head.error.code}]`;
    if (!head.truncated) return head.text;
    const offset = head.totalBytes - DEFAULT_RANGE_BYTES;
    const tail = await this.textRange({ ...query, offset, maxBytes: DEFAULT_RANGE_BYTES }, "tail");
    if (!tail.ok) return head.text;
    return `${head.text}\n… 中间内容已存入受管产物 ${record.id}，可按范围续读 …\n${tail.text}`;
  }

  remove(id: string): Promise<boolean> {
    return this.referenceEdits.run(async () => {
      const record = this.records.get(id);
      if (!record) return false;
      const shared = this.hasOtherReference(record);
      if (!shared) {
        // A restart between unlink and deletion can retry this registered path.
        await this.commit({ ...record, state: "incomplete", incompleteReason: "正在清理受管产物。" });
        await this.options.files.remove(record.relativePath);
      }
      await this.options.persistence.deleteArtifact(id);
      this.records.delete(id);
      return true;
    });
  }

  list(): ManagedArtifactRecord[] {
    return [...this.records.values()].map((record) => structuredClone(record));
  }

  private hasOtherReference(record: ManagedArtifactRecord): boolean {
    for (const other of this.records.values()) {
      if (other.id !== record.id && other.relativePath === record.relativePath) return true;
    }
    return false;
  }

  private async commit(record: ManagedArtifactRecord): Promise<void> {
    await this.options.persistence.saveArtifact(record);
    this.records.set(record.id, record);
  }
}

function failure(
  code: "ARTIFACT_NOT_FOUND" | "ARTIFACT_NOT_OWNED" | "ARTIFACT_INCOMPLETE" | "ARTIFACT_RANGE_INVALID" | "ARTIFACT_READ_FAILED",
  message: string,
): ArtifactReadResult {
  return { ok: false, error: { code, message } };
}
