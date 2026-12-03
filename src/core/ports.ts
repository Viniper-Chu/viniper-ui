import { CoordinationEnvelope } from "./coordination-contracts";
import { PersistedApplication, RuntimeEvent } from "./contracts";
import { ProjectInstructionReadResult } from "./instruction-contracts";
import {
  LoadedSkill,
  PersistedExtensionMetadata,
  PluginRecord,
  SkillMetadata,
  ExtensionVersionState,
} from "./extension-contracts";
import { ScheduleDefinition, ScheduleHistoryRecord } from "./scheduler-contracts";
import { LegacyProviderConnectionSettings, ProviderConnectionSettings, SecretReference } from "./security-contracts";
import { RunUsageSnapshot } from "./telemetry-contracts";
import { WorkspaceSnapshot } from "./programming-contracts";
import { MemoryEntry } from "./memory-contracts";
import { ContextSummaryGeneration } from "./compaction-contracts";
import { StoredProjectIndexSnapshot } from "./project-index-contracts";
import { RoutingSnapshot } from "./routing-contracts";
import { ManagedArtifactRecord } from "./artifact-contracts";
import { LocalModelRecord } from "./local-model-contracts";

/** Structural edits leave the history of every retained session untouched. */
export interface SessionCatalogChange extends Pick<PersistedApplication, "productVersion" | "activeSessionId"> {
  added: PersistedApplication["sessions"];
  removed: string[];
}

export interface StoredCatalogIdentity {
  activeSessionId: string;
  sessionIds: string[];
}

export interface RuntimePersistence {
  load(): Promise<{ application: PersistedApplication; events: RuntimeEvent[] } | null>;
  saveSnapshot(application: PersistedApplication): Promise<void>;
  commitCatalog?(change: SessionCatalogChange): Promise<void>;
  readCatalogIdentity?(): Promise<StoredCatalogIdentity | null>;
  appendEvent(event: RuntimeEvent): Promise<void>;
  /** Omitted by snapshot stores that need every session to replace their file. */
  readonly eventSnapshotScope?: "owner";
  commitEvent(event: RuntimeEvent, application: PersistedApplication): Promise<RuntimeCommitReceipt>;
  /** An atomic store may confirm an event after its commit call lost the reply. */
  readCommittedEvent?(id: string): Promise<RuntimeEvent | undefined>;
  /** Durable streaming tail; replayed after the last snapshot on recovery. */
  commitDeltaEvent?(event: RuntimeEvent): Promise<RuntimeCommitReceipt>;
}

export interface RuntimeCommitReceipt {
  event: RuntimeEvent;
  duplicate: boolean;
}

export interface PermissionAccessPersistence {
  loadTrustedProjectRoots(): Promise<string[]>;
  saveTrustedProjectRoots(roots: string[]): Promise<void>;
}

export interface ProjectInstructionSource {
  readCanonical(workingDirectory: string): Promise<ProjectInstructionReadResult>;
}

export interface CoordinationPersistence {
  loadCoordination(): Promise<CoordinationEnvelope[]>;
  appendCoordination(envelope: CoordinationEnvelope): Promise<void>;
}

export interface TelemetryPersistence {
  loadUsage(): Promise<RunUsageSnapshot[]>;
  appendUsage(usage: RunUsageSnapshot): Promise<void>;
}

export interface SchedulerPersistence {
  /** Omit the limit for a complete archive; runtime previews keep the newest rows of each owner. */
  loadSchedules(recentPerSchedule?: number): Promise<{ definitions: ScheduleDefinition[]; history: ScheduleHistoryRecord[] }>;
  loadScheduleOccurrence(id: string): Promise<ScheduleHistoryRecord | undefined>;
  commitScheduleChanges(definitions: ScheduleDefinition[], records: ScheduleHistoryRecord[]): Promise<void>;
}

export interface ExtensionPersistence {
  loadExtensionMetadata(): Promise<PersistedExtensionMetadata>;
  /** Replace the complete document, including omitted optional fields. */
  saveExtensionMetadata(metadata: PersistedExtensionMetadata): Promise<void>;
  /** Apply a synchronous edit to the latest complete record inside one storage transaction. */
  updateExtensionMetadata(update: (current: PersistedExtensionMetadata) => PersistedExtensionMetadata): Promise<void>;
}

export interface SecretReferencePersistence {
  loadSecretReferences(): Promise<SecretReference[]>;
  saveSecretReferences(references: SecretReference[]): Promise<void>;
}

export interface ProviderSettingsPersistence {
  loadProviderSettings(): Promise<ProviderConnectionSettings | LegacyProviderConnectionSettings | null>;
  saveProviderSettings(settings: ProviderConnectionSettings): Promise<void>;
}

export interface LocalModelPersistence {
  loadLocalModels(): Promise<LocalModelRecord[]>;
  saveLocalModels(records: LocalModelRecord[]): Promise<void>;
}

/**
 * Canonical persistence for workspace lifecycle records.  The platform
 * implementation may keep large worktrees and patches in managed files, but
 * the structured workspace state stays behind the application port.
 */
export interface WorkspacePersistence {
  loadWorkspaces(): Promise<WorkspaceSnapshot[]>;
  saveWorkspaces(records: WorkspaceSnapshot[]): Promise<void>;
}

export interface MemoryPersistence {
  loadMemoryEntries(): Promise<MemoryEntry[]>;
  /** Insert or update only the named entries in one transaction. */
  upsertMemoryEntries(entries: MemoryEntry[]): Promise<void>;
}

export interface RoutingPersistence {
  loadRoutingSnapshot(): Promise<RoutingSnapshot | null>;
  saveRoutingSnapshot(snapshot: RoutingSnapshot): Promise<void>;
}

export interface CompactionPersistence {
  loadCompactionGenerations(): Promise<ContextSummaryGeneration[]>;
  saveCompactionGeneration(generation: ContextSummaryGeneration): Promise<void>;
}

export interface ProjectIndexPersistence {
  loadLatestProjectIndexSnapshot(): Promise<StoredProjectIndexSnapshot | null>;
  saveProjectIndexSnapshot(snapshot: StoredProjectIndexSnapshot): Promise<void>;
}

export interface ArtifactPersistence {
  loadArtifacts(): Promise<ManagedArtifactRecord[]>;
  saveArtifact(record: ManagedArtifactRecord): Promise<void>;
  deleteArtifact(id: string): Promise<void>;
}

export interface ArtifactFileRegistrar {
  registerExistingFile(input: {
    sessionId: string;
    runId: string;
    kind: "terminal-output" | "git-diff" | "project-diff" | "audit";
    absolutePath: string;
    retention?: ManagedArtifactRecord["retention"];
  }): Promise<ManagedArtifactRecord>;
}

export interface SecretVault {
  isEncryptionAvailable(): boolean;
  setSecret(id: string, value: string): Promise<void | "unchanged">;
  readSecret(id: string): Promise<string | null>;
  deleteSecret(id: string): Promise<void>;
  isConfigured(id: string): Promise<boolean>;
}

export interface SkillSource {
  listMetadata(): Promise<SkillMetadata[]>;
  load(id: string): Promise<LoadedSkill>;
}

export interface PluginSource {
  discover(): Promise<PluginRecord[]>;
}

export interface ExtensionProcessInvocation {
  extensionId: string;
  version: ExtensionVersionState;
  payload: unknown;
  entryOverride?: string;
  signal?: AbortSignal;
}

export type ExtensionProcessResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

export interface ExtensionProcessHost {
  invoke(input: ExtensionProcessInvocation): Promise<ExtensionProcessResult>;
  dispose(): Promise<void>;
}
