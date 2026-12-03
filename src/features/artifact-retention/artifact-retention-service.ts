import { errorMessage } from "../../core/runtime-error-contracts";
import { artifactExpiresAt, type ManagedArtifactRecord } from "../../core/artifact-contracts";

export interface ArtifactRetentionSource {
  list(): ManagedArtifactRecord[] | Promise<ManagedArtifactRecord[]>;
  remove(id: string): Promise<boolean | void>;
  now?: () => number;
}

export interface ArtifactRetentionResult {
  removed: string[];
  skipped: string[];
  failed: Array<{ id: string; message: string }>;
}

export class ArtifactRetentionService {
  constructor(private readonly source: ArtifactRetentionSource) {}

  async cleanup(): Promise<ArtifactRetentionResult> {
    const result: ArtifactRetentionResult = { removed: [], skipped: [], failed: [] };
    const now = this.source.now?.() ?? Date.now();
    for (const record of await this.source.list()) {
      const expiresAt = artifactExpiresAt(record);
      if (record.regenerable !== true || expiresAt === null || now < expiresAt) {
        result.skipped.push(record.id);
        continue;
      }
      try {
        if ((await this.source.remove(record.id)) !== false) result.removed.push(record.id);
        else result.skipped.push(record.id);
      } catch (error) {
        result.failed.push({ id: record.id, message: errorMessage(error) });
      }
    }
    return result;
  }
}
