import { SerialOperations } from "../../core/serial-operations";
import { errorMessage } from "../../core/runtime-error-contracts";
import { DEFAULT_AGENT_ENGINE, type AgentEngineId } from "../../core/agent-engine-contracts";
import { runIdFromEventPayload } from "../../core/runtime-event-identity";
import type { DiagnosticEntry } from "../../core/cp7-contracts";
import { constants } from "node:fs";
import { access, copyFile, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, relative } from "node:path";
import { CoordinationEnvelope } from "../../core/coordination-contracts";
import {
  PersistedApplication,
  PersistedSessionSnapshot,
  RuntimeEvent,
  PRODUCT_VERSION,
} from "../../core/contracts";
import { PersistedExtensionMetadata } from "../../core/extension-contracts";
import {
  CoordinationPersistence,
  ExtensionPersistence,
  PermissionAccessPersistence,
  ProviderSettingsPersistence,
  RuntimePersistence,
  RuntimeCommitReceipt,
  SessionCatalogChange,
  StoredCatalogIdentity,
  MemoryPersistence, RoutingPersistence, CompactionPersistence, ProjectIndexPersistence,
  ArtifactPersistence,
  SchedulerPersistence,
  SecretReferencePersistence,
  TelemetryPersistence,
  WorkspacePersistence,
  LocalModelPersistence,
} from "../../core/ports";
import { ScheduleDefinition, ScheduleHistoryRecord } from "../../core/scheduler-contracts";
import { LegacyProviderConnectionSettings, ProviderConnectionSettings, SecretReference } from "../../core/security-contracts";
import { RunUsageSnapshot } from "../../core/telemetry-contracts";
import { WorkspaceSnapshot } from "../../core/programming-contracts";
import { MemoryEntry } from "../../core/memory-contracts";
import { ContextSummaryGeneration } from "../../core/compaction-contracts";
import { StoredProjectIndexSnapshot } from "../../core/project-index-contracts";
import { RoutingSnapshot } from "../../core/routing-contracts";
import { artifactExpiresAt, type ManagedArtifactRecord } from "../../core/artifact-contracts";
import { FileStore, legacyStoreFiles } from "./file-store";
import { LocalModelRecord } from "../../core/local-model-contracts";

export type MigrationFailurePoint = "after-copy" | "after-import";

export interface SQLiteStoreOptions {
  migrationFailure?: MigrationFailurePoint;
}

type DatabaseRow = Record<string, unknown>;

interface LegacyData {
  application: PersistedApplication | null;
  events: RuntimeEvent[];
  coordination: CoordinationEnvelope[];
  usage: RunUsageSnapshot[];
  schedules: { definitions: ScheduleDefinition[]; history: ScheduleHistoryRecord[] };
  extensions: PersistedExtensionMetadata;
  secretReferences: SecretReference[];
  providerSettings: ProviderConnectionSettings | LegacyProviderConnectionSettings | null;
  trustedProjects: string[];
  workspaces: WorkspaceSnapshot[];
}

const STORAGE_SCHEMA_VERSION = 2;
export class SQLiteStoreError extends Error {}

/**
 * The single structured persistence implementation used by the application
 * bootstrap.  Large output files remain outside this class; this store keeps
 * their relative references and lifecycle metadata only.
 */
export class SQLiteStore implements RuntimePersistence, CoordinationPersistence, TelemetryPersistence,
  SchedulerPersistence, ExtensionPersistence, SecretReferencePersistence, ProviderSettingsPersistence,
  PermissionAccessPersistence, WorkspacePersistence, MemoryPersistence, RoutingPersistence, CompactionPersistence, ProjectIndexPersistence, ArtifactPersistence, LocalModelPersistence {
  readonly databasePath: string;
  readonly rollbackRoot: string;
  private readonly stagePath: string;
  private database?: DatabaseSync;
  private readonly connectionChanges = new SerialOperations();

  readonly eventSnapshotScope = "owner" as const;

  constructor(
    private readonly rootDir: string,
    private readonly options: SQLiteStoreOptions = {},
  ) {
    this.databasePath = join(rootDir, "harness.sqlite");
    this.stagePath = `${this.databasePath}.migration`;
    this.rollbackRoot = join(rootDir, "migration-rollback");
  }

  initialize(): Promise<void> {
    return this.connectionChanges.run(async () => {
      if (this.database) return;
      await mkdir(this.rootDir, { recursive: true });
      if (await fileExists(this.databasePath)) {
        await removeIfExists(this.stagePath);
      } else {
        const legacyPaths = await existingLegacyPaths(this.rootDir);
        if (legacyPaths.length) await this.migrateLegacy(legacyPaths);
      }
      this.database = openDatabase(this.databasePath);
    });
  }

  close(): Promise<void> {
    return this.connectionChanges.run(() => {
      if (!this.database) return;
      try { this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
      this.database.close();
      this.database = undefined;
    });
  }

  async load(): Promise<{ application: PersistedApplication; events: RuntimeEvent[] } | null> {
    const database = this.requiredDatabase();
    const sessionRows = database.prepare("SELECT * FROM sessions ORDER BY created_at, session_id").all() as DatabaseRow[];
    if (sessionRows.length === 0) return null;
    const messageRows = database.prepare("SELECT * FROM messages ORDER BY session_id, sequence_no").all() as DatabaseRow[];
    const historyRows = database.prepare("SELECT * FROM provider_history ORDER BY session_id, sequence_no").all() as DatabaseRow[];
    const queueRows = database.prepare("SELECT * FROM queue_items ORDER BY session_id, sequence_no").all() as DatabaseRow[];
    const messagesBySession = groupRows(messageRows, "session_id");
    const historyBySession = groupRows(historyRows, "session_id");
    const queueBySession = groupRows(queueRows, "session_id");
    const sessions = sessionRows.map((row) => {
      const payload = parseJson<PersistedSessionSnapshot>(row.payload_json, "sessions.payload_json");
      return {
        ...payload,
        messages: (messagesBySession.get(stringValue(row.session_id)) ?? []).map((item) => parseJson(item.payload_json, "messages.payload_json")),
        providerHistory: (historyBySession.get(stringValue(row.session_id)) ?? []).map((item) => parseJson(item.payload_json, "provider_history.payload_json")),
        queue: (queueBySession.get(stringValue(row.session_id)) ?? []).map((item) => parseJson(item.payload_json, "queue_items.payload_json")),
      } as PersistedSessionSnapshot;
    });
    const state = database.prepare("SELECT active_session_id FROM app_state WHERE id = 1").get() as DatabaseRow | undefined;
    const sessionEngines = new Map(sessions.map((session) => [session.id, session.engineId === "claude-code" ? "claude-code" as const : "viniper" as const]));
    const events = (database.prepare("SELECT sequence_no, id, engine_id, session_id, run_id, item_id, type, timestamp, payload_json FROM events ORDER BY sequence_no").all() as DatabaseRow[])
      .map(row => eventFromRow(row, sessionEngines.get(stringValue(row.session_id))));
    return {
      application: {
        schemaVersion: 3,
        productVersion: PRODUCT_VERSION,
        activeSessionId: activeSessionIdFrom(state),
        sessions,
      },
      events,
    };
  }

  async saveSnapshot(application: PersistedApplication): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      const keep = new Set(application.sessions.map((session) => session.id));
      const existing = database.prepare("SELECT session_id FROM sessions").all() as DatabaseRow[];
      for (const row of existing) {
        const sessionId = stringValue(row.session_id);
        if (keep.has(sessionId)) continue;
        deleteSessionData(database, sessionId);
      }
      saveApplication(database, application);
    });
  }

  async readCatalogIdentity(): Promise<StoredCatalogIdentity | null> {
    const rows = this.requiredDatabase().prepare(
      "SELECT session_id, active_session_id FROM sessions LEFT JOIN app_state ON app_state.id = 1"
    ).all() as DatabaseRow[];
    return rows.length ? {activeSessionId: activeSessionIdFrom(rows[0]), sessionIds: rows.map(row => stringValue(row.session_id))} : null;
  }

  async commitCatalog(change: SessionCatalogChange): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      for (const id of change.removed) deleteSessionData(database, id);
      saveApplication(database, { ...change, sessions: change.added });
    });
  }

  async appendEvent(event: RuntimeEvent): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      insertEvent(database, event);
      updateRunProjection(database, event);
    });
  }

  async commitEvent(event: RuntimeEvent, application: PersistedApplication): Promise<RuntimeCommitReceipt> {
    const database = this.requiredDatabase();
    return inTransaction(database, () => {
      const existing = storedEvent(database, event.id);
      if (existing) return { event: existing, duplicate: true };
      const committed = insertEvent(database, event);
      saveActiveSession(database, application);
      for (const session of application.sessions) {
        if (session.id === committed.sessionId) {
          saveSession(database, { ...session, replayCursor: committed.sequence ?? session.replayCursor });
        } else if (!sessionExists(database, session.id)) {
          saveSession(database, session);
        }
      }
      updateRunProjection(database, committed);
      return { event: committed, duplicate: false };
    });
  }

  async readCommittedEvent(id: string): Promise<RuntimeEvent | undefined> {
    return storedEvent(this.requiredDatabase(), id);
  }

  async commitDeltaEvent(event: RuntimeEvent): Promise<RuntimeCommitReceipt> {
    const database = this.requiredDatabase();
    return inTransaction(database, () => {
      const existing = storedEvent(database, event.id);
      if (existing) return { event: existing, duplicate: true };
      const committed = insertEvent(database, event);
      updateRunProjection(database, committed);
      return { event: committed, duplicate: false };
    });
  }

  async loadMemoryEntries(): Promise<MemoryEntry[]> {
    return this.rows("SELECT payload_json FROM memory_entries ORDER BY created_at")
      .map((row) => parseJson<MemoryEntry>(row.payload_json, "memory_entries.payload_json"));
  }

  async upsertMemoryEntries(entries: MemoryEntry[]): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      const statement = database.prepare(`INSERT INTO memory_entries (id, scope, status, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status,
        payload_json = excluded.payload_json, updated_at = excluded.updated_at`);
      for (const entry of entries) statement.run(entry.id, entry.scope, entry.status, JSON.stringify(entry), entry.createdAt, entry.updatedAt);
    });
  }

  async loadRoutingSnapshot(): Promise<RoutingSnapshot | null> {
    const row = this.requiredDatabase().prepare("SELECT value_json FROM settings WHERE key = 'cp3.routing'").get() as DatabaseRow | undefined;
    return row ? parseJson<RoutingSnapshot>(row.value_json, "settings.cp3.routing") : null;
  }

  async saveRoutingSnapshot(snapshot: RoutingSnapshot): Promise<void> {
    const database = this.requiredDatabase();
    database.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('cp3.routing', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
      .run(JSON.stringify(snapshot), Date.now());
  }

  async loadCompactionGenerations(): Promise<ContextSummaryGeneration[]> {
    return this.rows("SELECT payload_json FROM context_summary_generations ORDER BY created_at")
      .map((row) => parseJson<ContextSummaryGeneration>(row.payload_json, "context_summary_generations.payload_json"));
  }

  async saveCompactionGeneration(generation: ContextSummaryGeneration): Promise<void> {
    this.requiredDatabase().prepare("INSERT INTO context_summary_generations (id, session_id, created_at, payload_json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(generation.id, generation.sessionId, generation.createdAt, JSON.stringify(generation));
  }

  async loadLatestProjectIndexSnapshot(): Promise<StoredProjectIndexSnapshot | null> {
    const row = this.requiredDatabase().prepare(
      "SELECT payload_json FROM project_index_snapshots ORDER BY revision DESC, rowid DESC LIMIT 1",
    ).get();
    return row ? parseJson<StoredProjectIndexSnapshot>(row.payload_json, "project_index_snapshots.payload_json") : null;
  }

  async saveProjectIndexSnapshot(snapshot: StoredProjectIndexSnapshot): Promise<void> {
    const id = snapshot.projectRoot ?? "disabled";
    this.requiredDatabase().prepare("INSERT INTO project_index_snapshots (id, project_root, revision, payload_json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_root = excluded.project_root, revision = excluded.revision, payload_json = excluded.payload_json")
      .run(id, snapshot.projectRoot ?? null, snapshot.revision, JSON.stringify(snapshot));
  }

  async loadCoordination(): Promise<CoordinationEnvelope[]> {
    return this.rows("SELECT payload_json FROM coordination ORDER BY sequence_no")
      .map((row) => parseJson<CoordinationEnvelope>(row.payload_json, "coordination.payload_json"));
  }

  async appendCoordination(envelope: CoordinationEnvelope): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      insertCoordination(database, envelope);
    });
  }

  async loadUsage(): Promise<RunUsageSnapshot[]> {
    return this.rows("SELECT payload_json FROM usage ORDER BY sequence_no")
      .map((row) => parseJson<RunUsageSnapshot>(row.payload_json, "usage.payload_json"));
  }

  async appendUsage(usage: RunUsageSnapshot): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      insertUsage(database, usage);
    });
  }

  async loadSchedules(recentPerSchedule?: number): Promise<{ definitions: ScheduleDefinition[]; history: ScheduleHistoryRecord[] }> {
    const database = this.requiredDatabase();
    if (recentPerSchedule !== undefined && (!Number.isSafeInteger(recentPerSchedule) || recentPerSchedule < 0))
      throw new RangeError("Schedule history limit must be a non-negative integer.");
    const history = recentPerSchedule === undefined
      ? this.rows("SELECT payload_json FROM schedule_history ORDER BY sequence_no")
      : database.prepare(`SELECT payload_json FROM schedule_history WHERE sequence_no IN (
          SELECT sequence_no FROM (
            SELECT sequence_no, ROW_NUMBER() OVER (PARTITION BY schedule_id ORDER BY sequence_no DESC) AS position
            FROM schedule_history
          ) WHERE position <= ?
        ) ORDER BY sequence_no`).all(recentPerSchedule) as DatabaseRow[];
    return {
      definitions: this.rows("SELECT payload_json FROM schedules ORDER BY created_at").map(row => parseJson<ScheduleDefinition>(row.payload_json, "schedules.payload_json")),
      history: history.map(row => parseJson<ScheduleHistoryRecord>(row.payload_json, "schedule_history.payload_json")),
    };
  }

  async loadScheduleOccurrence(id: string): Promise<ScheduleHistoryRecord | undefined> {
    const row = this.requiredDatabase().prepare("SELECT payload_json FROM schedule_history WHERE id = ?").get(id);
    return row && parseJson<ScheduleHistoryRecord>(row.payload_json, "schedule_history.payload_json");
  }

  async commitScheduleChanges(definitions: ScheduleDefinition[], records: ScheduleHistoryRecord[]): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      for (const definition of definitions) insertSchedule(database, definition);
      for (const record of records) insertScheduleHistory(database, record);
    });
  }

  async loadExtensionMetadata(): Promise<PersistedExtensionMetadata> {
    return readExtensionMetadata(this.requiredDatabase());
  }

  async saveExtensionMetadata(metadata: PersistedExtensionMetadata): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      insertExtensionMetadata(database, metadata);
    });
  }

  async updateExtensionMetadata(update: (current: PersistedExtensionMetadata) => PersistedExtensionMetadata): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => insertExtensionMetadata(database, update(readExtensionMetadata(database))));
  }

  async loadSecretReferences(): Promise<SecretReference[]> {
    return (this.requiredDatabase().prepare("SELECT id, configured, updated_at FROM secret_references ORDER BY id").all() as DatabaseRow[])
      .map((row) => ({ id: stringValue(row.id), configured: numberValue(row.configured) === 1, updatedAt: numberValue(row.updated_at) }));
  }

  async saveSecretReferences(references: SecretReference[]): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      database.exec("DELETE FROM secret_references");
      for (const reference of references) insertSecretReference(database, reference);
    });
  }

  async loadProviderSettings(): Promise<ProviderConnectionSettings | LegacyProviderConnectionSettings | null> {
    const row = this.requiredDatabase().prepare("SELECT payload_json FROM provider_settings WHERE id = 1").get() as DatabaseRow | undefined;
    return row ? parseJson<ProviderConnectionSettings | LegacyProviderConnectionSettings>(row.payload_json, "provider_settings.payload_json") : null;
  }

  async saveProviderSettings(settings: ProviderConnectionSettings): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      insertProviderSettings(database, settings);
    });
  }

  async loadLocalModels(): Promise<LocalModelRecord[]> {
    const row = this.requiredDatabase().prepare("SELECT value_json FROM settings WHERE key = 'cp6.local-models'").get() as DatabaseRow | undefined;
    return row ? parseJson<LocalModelRecord[]>(row.value_json, "settings.cp6.local-models") : [];
  }

  async saveLocalModels(records: LocalModelRecord[]): Promise<void> {
    this.requiredDatabase().prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('cp6.local-models', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
      .run(JSON.stringify(records), Date.now());
  }

  countDiagnosticEntries(): number {
    const row = this.requiredDatabase().prepare(`
      SELECT (SELECT COUNT(*) FROM diagnostic_entries) + COALESCE(
        (SELECT json_array_length(value_json) FROM settings WHERE key = 'cp7.diagnostics'), 0) AS total
    `).get();
    return Number(row!.total);
  }

  appendDiagnosticEntries(entries: readonly DiagnosticEntry[]): void {
    const db = this.requiredDatabase();
    const insert = db.prepare("INSERT INTO diagnostic_entries (run_id, payload_json) VALUES (?, ?)");
    inTransaction(db, () => {
      for (const entry of entries) insert.run(entry.runId ?? null, JSON.stringify(entry));
    });
  }

  readDiagnosticEntries(limit?: number, runId?: string): DiagnosticEntry[] {
    if (limit === 0) return [];
    const db = this.requiredDatabase();
    const parameters = runId === undefined ? [] : [runId];
    const recent = db.prepare(`SELECT payload_json FROM diagnostic_entries
      ${runId === undefined ? "" : "WHERE run_id = ?"} ORDER BY id DESC LIMIT ?`)
      .all(...parameters, limit ?? -1).reverse();
    const decode = (row: DatabaseRow) => parseJson<DiagnosticEntry>(row.payload_json, "diagnostics");
    if (limit !== undefined && recent.length === limit) return recent.map(decode);

    // Releases before revision 3 stored one JSON array. Read that immutable prefix
    // only for startup or history/export, and keep new writes independent of its size.
    const legacy = db.prepare(`SELECT j.value AS payload_json FROM settings AS s, json_each(s.value_json) AS j
      WHERE s.key = 'cp7.diagnostics' ${runId === undefined ? "" : "AND json_extract(j.value, '$.runId') = ?"}
      ORDER BY j.key DESC LIMIT ?`).all(...parameters, limit === undefined ? -1 : limit - recent.length).reverse();
    return legacy.concat(recent).map(decode);
  }

  async loadSetting<T>(key: string): Promise<T | undefined> {
    const row = this.requiredDatabase().prepare("SELECT value_json FROM settings WHERE key = ?").get(key) as DatabaseRow | undefined;
    return row ? parseJson<T>(row.value_json, `settings.${key}`) : undefined;
  }

  async saveSetting<T>(key: string, value: T): Promise<void> {
    this.requiredDatabase().prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
      .run(key, JSON.stringify(value), Date.now());
  }

  async loadTrustedProjectRoots(): Promise<string[]> {
    return (this.requiredDatabase().prepare("SELECT root FROM trusted_projects ORDER BY root").all() as DatabaseRow[])
      .map((row) => stringValue(row.root));
  }

  async saveTrustedProjectRoots(roots: string[]): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      database.exec("DELETE FROM trusted_projects");
      for (const root of [...new Set(roots)]) insertTrustedProject(database, root);
    });
  }

  async loadWorkspaces(): Promise<WorkspaceSnapshot[]> {
    return this.rows("SELECT payload_json FROM workspaces ORDER BY created_at, id")
      .map((row) => parseJson<WorkspaceSnapshot>(row.payload_json, "workspaces.payload_json"));
  }

  async saveWorkspaces(records: WorkspaceSnapshot[]): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => {
      database.exec("DELETE FROM workspaces");
      for (const record of records) insertWorkspace(database, record);
    });
  }

  async loadArtifacts(): Promise<ManagedArtifactRecord[]> {
    return this.rows("SELECT payload_json FROM file_references ORDER BY created_at, id")
      .map((row) => parseJson<ManagedArtifactRecord>(row.payload_json, "file_references.payload_json"));
  }

  async saveArtifact(record: ManagedArtifactRecord): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => insertArtifact(database, record));
  }

  async deleteArtifact(id: string): Promise<void> {
    const database = this.requiredDatabase();
    inTransaction(database, () => { database.prepare("DELETE FROM file_references WHERE id = ?").run(id); });
  }

  private rows(sql: string): DatabaseRow[] {
    return this.requiredDatabase().prepare(sql).all() as DatabaseRow[];
  }

  private requiredDatabase(): DatabaseSync {
    if (!this.database) throw new SQLiteStoreError("SQLiteStore 尚未初始化。");
    return this.database;
  }

  private async migrateLegacy(paths: string[]): Promise<void> {
    await removeIfExists(this.stagePath);
    const rollbackDirectory = await createRollbackCopy(this.rootDir, this.rollbackRoot, paths);
    if (this.options.migrationFailure === "after-copy") {
      throw new SQLiteStoreError(`MIGRATION_INTERRUPTED: rollback copy prepared at ${relative(this.rootDir, rollbackDirectory)}`);
    }

    const legacy = await readLegacyData(this.rootDir);
    let stage: DatabaseSync | undefined;
    let preserveStage = false;
    try {
      stage = openDatabase(this.stagePath, false);
      inTransaction(stage, () => {
        if (legacy.application) saveApplication(stage!, legacy.application);
        for (const event of legacy.events) insertEvent(stage!, event);
        for (const envelope of legacy.coordination) insertCoordination(stage!, envelope);
        for (const usage of legacy.usage) insertUsage(stage!, usage);
        for (const definition of legacy.schedules.definitions) insertSchedule(stage!, definition);
        for (const record of legacy.schedules.history) insertScheduleHistory(stage!, record);
        if (legacy.extensions) insertExtensionMetadata(stage!, legacy.extensions);
        for (const reference of legacy.secretReferences) insertSecretReference(stage!, reference);
        if (legacy.providerSettings) insertProviderSettings(stage!, legacy.providerSettings);
        for (const root of legacy.trustedProjects) insertTrustedProject(stage!, root);
        for (const record of legacy.workspaces) insertWorkspace(stage!, record);
        stage!.prepare("INSERT INTO schema_meta (key, value) VALUES ('migration_status', 'complete') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
      });
      stage.close();
      stage = undefined;
      if (this.options.migrationFailure === "after-import") {
        preserveStage = true;
        throw new SQLiteStoreError("MIGRATION_INTERRUPTED: staged database retained for startup recovery");
      }
      await rename(this.stagePath, this.databasePath);
    } catch (error) {
      stage?.close();
      if (!preserveStage) await removeIfExists(this.stagePath);
      throw error;
    }
  }
}

function openDatabase(path: string, enableWal = true): DatabaseSync {
  const database = new DatabaseSync(path, { timeout: 2500 });
  try {
    database.exec("PRAGMA foreign_keys = ON");
    if (enableWal) {
      try {
        database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      } catch {}
    }
    ensureSchema(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function ensureSchema(database: DatabaseSync): void {
  const existingVersion = Number((database.prepare("PRAGMA user_version").get() as DatabaseRow | undefined)?.user_version ?? 0);
  if (existingVersion > STORAGE_SCHEMA_VERSION) {
    throw new SQLiteStoreError(`SCHEMA_NEWER_UNSUPPORTED: database version ${existingVersion} is newer than ${STORAGE_SCHEMA_VERSION}`);
  }
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      product_version TEXT NOT NULL,
      active_session_id TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      working_directory TEXT NOT NULL,
      project_access_enabled INTEGER NOT NULL DEFAULT 0,
      project_selected_by TEXT,
      selected_model TEXT NOT NULL,
      selected_provider_id TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      status TEXT NOT NULL,
      active_run_id TEXT,
      unread INTEGER NOT NULL,
      pinned INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      sequence_no INTEGER NOT NULL,
      role TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_session_sequence ON messages(session_id, sequence_no);
    CREATE TABLE IF NOT EXISTS provider_history (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      sequence_no INTEGER NOT NULL,
      role TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS provider_history_session_sequence ON provider_history(session_id, sequence_no);
    CREATE TABLE IF NOT EXISTS queue_items (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      sequence_no INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS queue_session_sequence ON queue_items(session_id, sequence_no);
    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      sequence_no INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      engine_id TEXT NOT NULL DEFAULT 'viniper',
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      run_id TEXT,
      item_id TEXT,
      type TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_session_sequence ON events(session_id, sequence_no);
    CREATE TABLE IF NOT EXISTS coordination (
      sequence_no INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      source_session_id TEXT NOT NULL REFERENCES sessions(session_id),
      target_session_id TEXT NOT NULL REFERENCES sessions(session_id),
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedule_history (
      sequence_no INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      schedule_id TEXT NOT NULL,
      session_id TEXT,
      triggered_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS schedule_history_owner_sequence ON schedule_history(schedule_id, sequence_no DESC);
    CREATE TABLE IF NOT EXISTS usage (
      sequence_no INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES sessions(session_id),
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS provider_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      schema_version INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS secret_references (
      id TEXT PRIMARY KEY,
      configured INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS trusted_projects (
      root TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS extension_metadata (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS file_references (
      id TEXT PRIMARY KEY,
      relative_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      size_bytes INTEGER,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recovery_checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES sessions(session_id),
      run_id TEXT,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runtime_leases (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      owner_id TEXT NOT NULL,
      state TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS diagnostic_entries (
      id INTEGER PRIMARY KEY, run_id TEXT, payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS diagnostic_entries_run ON diagnostic_entries(run_id, id);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_entries (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_summary_generations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_index_snapshots (
      id TEXT PRIMARY KEY,
      project_root TEXT,
      revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_index_by_revision ON project_index_snapshots(revision);
    INSERT INTO schema_meta (key, value) VALUES ('storage_schema_version', '2')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value;
    INSERT INTO schema_meta (key, value) VALUES ('migration_status', 'ready')
      ON CONFLICT(key) DO NOTHING;
  `);
  ensureColumn(database, "events", "engine_id", "TEXT NOT NULL DEFAULT 'viniper'");
  ensureColumn(database, "events", "item_id", "TEXT");
  if (existingVersion < STORAGE_SCHEMA_VERSION) database.exec(`PRAGMA user_version = ${STORAGE_SCHEMA_VERSION}`);
}

function deleteSessionData(database: DatabaseSync, id: string): void {
  database.prepare("DELETE FROM coordination WHERE source_session_id = ? OR target_session_id = ?").run(id, id);
  database.prepare("DELETE FROM usage WHERE session_id = ?").run(id);
  database.prepare("DELETE FROM recovery_checkpoints WHERE session_id = ?").run(id);
  database.prepare("DELETE FROM sessions WHERE session_id = ?").run(id);
}

function activeSessionIdFrom(row?: DatabaseRow): string {
  if (!row || typeof row.active_session_id !== "string" || !row.active_session_id) {
    throw new SQLiteStoreError("STORAGE_CORRUPT: app_state.active_session_id is missing");
  }
  return row.active_session_id;
}

function saveActiveSession(database: DatabaseSync, application: Pick<PersistedApplication, "productVersion" | "activeSessionId">): void {
  database.prepare("INSERT INTO app_state (id, product_version, active_session_id) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET product_version = excluded.product_version, active_session_id = excluded.active_session_id")
    .run(application.productVersion, application.activeSessionId);
}

function saveApplication(database: DatabaseSync, application: Omit<PersistedApplication, "schemaVersion">): void {
  saveActiveSession(database, application);
  for (const session of application.sessions) saveSession(database, session);
}

function saveSession(database: DatabaseSync, session: PersistedSessionSnapshot): void {
  const { messages, providerHistory, queue, ...sessionPayload } = session;
  const payload = { ...sessionPayload } as Record<string, unknown>;
  delete payload.events;
  database.prepare(`INSERT INTO sessions (
    session_id, title, working_directory, project_access_enabled, project_selected_by,
    selected_model, selected_provider_id, permission_mode, status, active_run_id,
    unread, pinned, created_at, updated_at, payload_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(session_id) DO UPDATE SET
    title = excluded.title, working_directory = excluded.working_directory,
    project_access_enabled = excluded.project_access_enabled, project_selected_by = excluded.project_selected_by,
    selected_model = excluded.selected_model, selected_provider_id = excluded.selected_provider_id,
    permission_mode = excluded.permission_mode, status = excluded.status, active_run_id = excluded.active_run_id,
    unread = excluded.unread, pinned = excluded.pinned, created_at = excluded.created_at,
    updated_at = excluded.updated_at, payload_json = excluded.payload_json`).run(
    session.id,
    session.title,
    session.workingDirectory,
    session.projectAccess?.enabled ? 1 : 0,
    session.projectAccess?.selectedBy ?? null,
    session.selectedModel,
    session.selectedProviderId,
    session.permissionMode,
    session.status,
    session.activeRunId ?? null,
    session.unread ? 1 : 0,
    session.pinned ? 1 : 0,
    session.createdAt,
    session.updatedAt,
    JSON.stringify(payload),
  );
  database.prepare("DELETE FROM messages WHERE session_id = ?").run(session.id);
  const messageStatement = database.prepare("INSERT INTO messages (id, session_id, sequence_no, role, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)");
  for (const [sequence, message] of messages.entries()) {
    messageStatement.run(message.id, session.id, sequence, message.role, message.createdAt, JSON.stringify(message));
  }
  database.prepare("DELETE FROM provider_history WHERE session_id = ?").run(session.id);
  const historyStatement = database.prepare("INSERT INTO provider_history (id, session_id, sequence_no, role, payload_json) VALUES (?, ?, ?, ?, ?)");
  for (const [sequence, entry] of providerHistory.entries()) {
    historyStatement.run(entry.id, session.id, sequence, entry.role, JSON.stringify(entry));
  }
  database.prepare("DELETE FROM queue_items WHERE session_id = ?").run(session.id);
  const queueStatement = database.prepare("INSERT INTO queue_items (id, session_id, sequence_no, created_at, payload_json) VALUES (?, ?, ?, ?, ?)");
  for (const [sequence, item] of queue.entries()) {
    queueStatement.run(item.id, session.id, sequence, item.createdAt, JSON.stringify(item));
  }
  database.prepare("DELETE FROM runs WHERE session_id = ?").run(session.id);
  const activeRunIds = session.activeRunIds ?? (session.activeRunId ? [session.activeRunId] : []);
  for (const runId of activeRunIds) {
    database.prepare("INSERT INTO runs (run_id, session_id, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?)")
      .run(runId, session.id, session.status, session.updatedAt, JSON.stringify({ sessionId: session.id, runId, status: session.status }));
  }
}

function insertEvent(database: DatabaseSync, event: RuntimeEvent): RuntimeEvent {
  // Live events already carry their engine. Decode historical session JSON only
  // for untagged writes, keeping token streaming on the indexed presence check.
  const engineId = event.engineId === undefined
    ? storedSessionEngine(database, event.sessionId)
    : sessionExists(database, event.sessionId) ? event.engineId : undefined;
  if (!engineId) throw new SQLiteStoreError(`DATA_REFERENCE_MISSING: event ${event.id} references session ${event.sessionId}`);
  const turnId = event.turnId ?? runIdFromEventPayload(event.payload) ?? null;
  const result = database.prepare("INSERT INTO events (id, engine_id, session_id, run_id, item_id, type, timestamp, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(event.id, engineId, event.sessionId, turnId, event.itemId ?? null, event.type, event.timestamp, JSON.stringify(event.payload));
  return { ...event, engineId, threadId: event.threadId ?? event.sessionId, ...(turnId ? { turnId } : {}), sequence: Number(result.lastInsertRowid) };
}

function insertCoordination(database: DatabaseSync, envelope: CoordinationEnvelope): void {
  if (!sessionExists(database, envelope.sourceSessionId) || !sessionExists(database, envelope.targetSessionId)) {
    throw new SQLiteStoreError(`DATA_REFERENCE_MISSING: coordination ${envelope.id} references an unknown session`);
  }
  database.prepare("INSERT INTO coordination (id, source_session_id, target_session_id, type, status, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET source_session_id = excluded.source_session_id, target_session_id = excluded.target_session_id, type = excluded.type, status = excluded.status, created_at = excluded.created_at, updated_at = excluded.updated_at, payload_json = excluded.payload_json")
    .run(envelope.id, envelope.sourceSessionId, envelope.targetSessionId, envelope.type, envelope.status, envelope.createdAt, envelope.updatedAt, JSON.stringify(envelope));
}

function insertUsage(database: DatabaseSync, usage: RunUsageSnapshot): void {
  if (!sessionExists(database, usage.sessionId)) {
    throw new SQLiteStoreError(`DATA_REFERENCE_MISSING: usage ${usage.runId} references session ${usage.sessionId}`);
  }
  database.prepare("INSERT INTO usage (run_id, session_id, status, started_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET session_id = excluded.session_id, status = excluded.status, started_at = excluded.started_at, updated_at = excluded.updated_at, payload_json = excluded.payload_json")
    .run(usage.runId, usage.sessionId, usage.status, usage.startedAt, usage.updatedAt, JSON.stringify(usage));
}

function insertSchedule(database: DatabaseSync, definition: ScheduleDefinition): void {
  const inactiveHistory = !definition.enabled && (definition.status === "deleted" || definition.status === "project-invalid");
  if (!inactiveHistory && definition.target.kind === "existing-session" && !sessionExists(database, definition.target.sessionId)) {
    throw new SQLiteStoreError(`DATA_REFERENCE_MISSING: schedule ${definition.id} references session ${definition.target.sessionId}`);
  }
  database.prepare(`INSERT INTO schedules (id, name, enabled, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled,
    updated_at = excluded.updated_at, payload_json = excluded.payload_json`)
    .run(definition.id, definition.name, definition.enabled ? 1 : 0, definition.createdAt, definition.updatedAt, JSON.stringify(definition));
}

function insertScheduleHistory(database: DatabaseSync, record: ScheduleHistoryRecord): void {
  const result = database.prepare(`INSERT INTO schedule_history (id, schedule_id, session_id, triggered_at, status, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, triggered_at = excluded.triggered_at,
      status = excluded.status, payload_json = excluded.payload_json
    WHERE schedule_history.schedule_id = excluded.schedule_id AND schedule_history.status = 'unknown'
      AND excluded.status IN ('accepted', 'failed')`)
    .run(record.id, record.scheduleId, record.sessionId ?? null, record.triggeredAt, record.status, JSON.stringify(record));
  if (!result.changes) throw new SQLiteStoreError("Schedule receipt already belongs to a different or completed occurrence.");
}

function readExtensionMetadata(database: DatabaseSync): PersistedExtensionMetadata {
  const row = database.prepare("SELECT payload_json FROM extension_metadata WHERE id = 1").get() as DatabaseRow | undefined;
  return row ? parseJson<PersistedExtensionMetadata>(row.payload_json, "extension_metadata.payload_json") : { enabledSkillsBySession: {} };
}

function insertExtensionMetadata(database: DatabaseSync, metadata: PersistedExtensionMetadata): void {
  database.prepare("INSERT INTO extension_metadata (id, payload_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json")
    .run(JSON.stringify(metadata));
}

function insertSecretReference(database: DatabaseSync, reference: SecretReference): void {
  database.prepare("INSERT INTO secret_references (id, configured, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET configured = excluded.configured, updated_at = excluded.updated_at")
    .run(reference.id, reference.configured ? 1 : 0, reference.updatedAt);
}

function insertProviderSettings(database: DatabaseSync, settings: ProviderConnectionSettings | LegacyProviderConnectionSettings): void {
  rejectSecretFields(settings);
  database.prepare("INSERT INTO provider_settings (id, schema_version, payload_json) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET schema_version = excluded.schema_version, payload_json = excluded.payload_json")
    .run("schemaVersion" in settings ? settings.schemaVersion : 1, JSON.stringify(settings));
}

function insertTrustedProject(database: DatabaseSync, root: string): void {
  database.prepare("INSERT INTO trusted_projects (root) VALUES (?) ON CONFLICT(root) DO NOTHING").run(root);
}

function insertWorkspace(database: DatabaseSync, record: WorkspaceSnapshot): void {
  database.prepare("INSERT INTO workspaces (id, run_id, mode, status, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, mode = excluded.mode, status = excluded.status, created_at = excluded.created_at, updated_at = excluded.updated_at, payload_json = excluded.payload_json")
    .run(record.id, record.runId, record.mode, record.status, record.createdAt, record.updatedAt, JSON.stringify(record));
}

function insertArtifact(database: DatabaseSync, record: ManagedArtifactRecord): void {
  database.prepare(`INSERT INTO file_references (
      id, relative_path, kind, state, size_bytes, created_at, expires_at, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET relative_path = excluded.relative_path,
      kind = excluded.kind, state = excluded.state, size_bytes = excluded.size_bytes,
      created_at = excluded.created_at, expires_at = excluded.expires_at,
      payload_json = excluded.payload_json`).run(
    record.id,
    record.relativePath,
    record.kind,
    record.state,
    record.sizeBytes,
    record.createdAt,
    artifactExpiresAt(record),
    JSON.stringify(record),
  );
}

function updateRunProjection(database: DatabaseSync, event: RuntimeEvent): void {
  const runId = event.turnId ?? runIdFromEventPayload(event.payload);
  if (!runId) return;
  const status = event.type === "run.completed" ? "completed" : event.type === "run.cancelled" ? "cancelled" : event.type === "run.failed" ? "failed" : "running";
  database.prepare("INSERT INTO runs (run_id, session_id, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, payload_json = excluded.payload_json")
    .run(runId, event.sessionId, status, event.timestamp, JSON.stringify({ runId, sessionId: event.sessionId, status, eventType: event.type }));
}

function storedSessionEngine(database: DatabaseSync, id: string): AgentEngineId | undefined {
  const row = database.prepare("SELECT json_extract(payload_json, '$.engineId') AS owner FROM sessions WHERE session_id = ?").get(id);
  return row && (row.owner === "claude-code" ? "claude-code" : DEFAULT_AGENT_ENGINE);
}

function storedEvent(database: DatabaseSync, id: string): RuntimeEvent | undefined {
  const row = database.prepare("SELECT * FROM events WHERE id = ?").get(id) as DatabaseRow | undefined;
  if (!row) return undefined;
  return eventFromRow(row, row.engine_id === "claude-code" ? "claude-code" : storedSessionEngine(database, stringValue(row.session_id)));
}

function eventFromRow(row: DatabaseRow, sessionEngine: AgentEngineId = DEFAULT_AGENT_ENGINE): RuntimeEvent {
  return {
    id: stringValue(row.id),
    sequence: numberValue(row.sequence_no),
    engineId: row.engine_id === "claude-code" ? "claude-code" : sessionEngine,
    sessionId: stringValue(row.session_id),
    threadId: stringValue(row.session_id),
    ...(typeof row.run_id === "string" && row.run_id ? { turnId: row.run_id } : {}),
    ...(typeof row.item_id === "string" && row.item_id ? { itemId: row.item_id } : {}),
    type: row.type as RuntimeEvent["type"],
    timestamp: numberValue(row.timestamp),
    payload: parseJson(row.payload_json, "events.payload_json"),
  };
}

function ensureColumn(database: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all() as DatabaseRow[];
  if (columns.some((row) => row.name === column)) return;
  database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function sessionExists(database: DatabaseSync, sessionId: string): boolean {
  return Boolean(database.prepare("SELECT 1 AS present FROM sessions WHERE session_id = ?").get(sessionId));
}

function groupRows(rows: DatabaseRow[], key: string): Map<string, DatabaseRow[]> {
  const grouped = new Map<string, DatabaseRow[]>();
  for (const row of rows) {
    const value = stringValue(row[key]);
    const existing = grouped.get(value) ?? [];
    existing.push(row);
    grouped.set(value, existing);
  }
  return grouped;
}

function parseJson<T = unknown>(value: unknown, source: string): T {
  if (typeof value !== "string") throw new SQLiteStoreError(`STORAGE_CORRUPT: ${source} is not text`);
  try {
    return JSON.parse(value) as T;
  } catch (error) {
    throw new SQLiteStoreError(`STORAGE_CORRUPT: ${source}: ${errorMessage(error)}`);
  }
}

function stringValue(value: unknown): string {
  if (typeof value !== "string") throw new SQLiteStoreError("STORAGE_CORRUPT: expected text value");
  return value;
}

function numberValue(value: unknown): number {
  if (typeof value !== "number") throw new SQLiteStoreError("STORAGE_CORRUPT: expected numeric value");
  return value;
}

function inTransaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function rejectSecretFields(value: unknown): void {
  const forbidden = /^(api[-_]?key|secret|token|password|private[-_]?key|credential)$/iu;
  const visit = (current: unknown): void => {
    if (!current || typeof current !== "object") return;
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    for (const [key, item] of Object.entries(current)) {
      if (forbidden.test(key)) throw new SQLiteStoreError("SECRET_PLAINTEXT_REJECTED: secret fields belong in the platform vault");
      visit(item);
    }
  };
  visit(value);
}

async function readLegacyData(rootDir: string): Promise<LegacyData> {
  const legacy = new FileStore(rootDir);
  const workspacePath = join(rootDir, legacyStoreFiles.workspaces);
  const loaded = await legacy.load();
  const events = loaded?.events ?? await legacy.loadEvents().catch(error => {
    throw new SQLiteStoreError(`MIGRATION_INVALID: ${relative(process.cwd(), legacy.eventJournalPath)}: ${errorMessage(error)}`);
  });
  return {
    application: loaded?.application ?? null,
    events,
    coordination: await legacy.loadCoordination(),
    usage: await legacy.loadUsage(),
    schedules: await legacy.loadSchedules(),
    extensions: await legacy.loadExtensionMetadata(),
    secretReferences: await legacy.loadSecretReferences(),
    providerSettings: await legacy.loadProviderSettings(),
    trustedProjects: await legacy.loadTrustedProjectRoots(),
    workspaces: (await fileExists(workspacePath)) ? await parseLegacyWorkspaces(workspacePath) : [],
  };
}

async function parseLegacyWorkspaces(path: string): Promise<WorkspaceSnapshot[]> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as WorkspaceSnapshot[];
  } catch (error) {
    throw new SQLiteStoreError(`MIGRATION_INVALID: ${legacyStoreFiles.workspaces}: ${errorMessage(error)}`);
  }
}

async function existingLegacyPaths(rootDir: string): Promise<string[]> {
  const paths: string[] = [];
  for (const relativePath of Object.values(legacyStoreFiles)) {
    if (await fileExists(join(rootDir, relativePath))) paths.push(relativePath);
  }
  return paths;
}

async function createRollbackCopy(rootDir: string, rollbackRoot: string, relativePaths: string[]): Promise<string> {
  await mkdir(rollbackRoot, { recursive: true });
  const entries = await readdir(rollbackRoot, { withFileTypes: true });
  const existing = entries.find((entry) => entry.isDirectory());
  const target = existing ? join(rollbackRoot, existing.name) : join(rollbackRoot, `legacy-${Date.now()}`);
  await mkdir(target, { recursive: true });
  for (const relativePath of relativePaths) {
    const source = join(rootDir, relativePath);
    const destination = join(target, relativePath);
    if (await fileExists(destination)) continue;
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }
  return target;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new SQLiteStoreError(`Expected a regular storage file: ${path}`);
    await access(path, constants.R_OK);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function removeIfExists(path: string): Promise<void> {
  await rm(path, { force: true, recursive: false });
}
