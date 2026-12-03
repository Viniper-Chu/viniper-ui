export type ArtifactKind =
  | "tool-output"
  | "terminal-output"
  | "git-diff"
  | "project-diff"
  | "review"
  | "audit"
  | "memory"
  | "session-output";

const retentionDays = { "7d": 7, "30d": 30, "90d": 90, never: null } as const;
export type ArtifactRetention = keyof typeof retentionDays;

export function artifactExpiresAt(record: Pick<ManagedArtifactRecord, "createdAt" | "retention">): number | null {
  const days = retentionDays[record.retention];
  return typeof days === "number" && Number.isFinite(record.createdAt)
    ? record.createdAt + days * 86_400_000
    : null;
}
export type ArtifactState = "complete" | "incomplete" | "failed";

export interface ManagedArtifactRecord {
  id: string;
  sessionId: string;
  runId: string;
  kind: ArtifactKind;
  relativePath: string;
  state: ArtifactState;
  sizeBytes: number;
  createdAt: number;
  regenerable: boolean;
  retention: ArtifactRetention;
  mediaType?: string;
  incompleteReason?: string;
}

export interface ArtifactWriteInput {
  sessionId: string;
  runId: string;
  kind: ArtifactKind;
  text: string;
  regenerable: boolean;
  retention?: ArtifactRetention;
  mediaType?: string;
}

export interface ArtifactReadInput {
  artifactId: string;
  runId: string;
  offset?: number;
  maxBytes?: number;
}

export type ArtifactReadResult =
  | {
      ok: true;
      artifactId: string;
      offset: number;
      bytes: number;
      totalBytes: number;
      text: string;
      nextOffset: number | null;
      truncated: boolean;
      complete: boolean;
    }
  | {
      ok: false;
      error: { code: "ARTIFACT_NOT_FOUND" | "ARTIFACT_NOT_OWNED" | "ARTIFACT_INCOMPLETE" | "ARTIFACT_RANGE_INVALID" | "ARTIFACT_READ_FAILED"; message: string };
    };

export interface ArtifactSnapshot {
  records: ManagedArtifactRecord[];
}

/** A read resolves the full registered byte range or fails if the file changed. */
export interface ArtifactFiles {
  writeText(relativePath: string, text: string): Promise<void>;
  inspectFile(absolutePath: string): Promise<Pick<ManagedArtifactRecord, "relativePath" | "sizeBytes">>;
  readRange(relativePath: string, offset: number, length: number): Promise<Uint8Array>;
  remove(relativePath: string): Promise<void>;
}
