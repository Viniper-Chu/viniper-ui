import { PersistedApplication, PRODUCT_VERSION, SessionSnapshot } from "../../core/contracts";
import type { RuntimePersistence, SessionCatalogChange, StoredCatalogIdentity } from "../../core/ports";
import { cloneOptionalJson } from "../../core/json-snapshot";
import { createSessionSnapshot } from "./session-factory";
import { AgentEngineId, DEFAULT_AGENT_ENGINE } from "../../core/agent-engine-contracts";

export class SessionCatalog {
  private readonly sessions = new Map<string, SessionSnapshot>();
  private activeSessionId = "";
  private unconfirmed?: SessionCatalog;

  restore(sessions: SessionSnapshot[], activeSessionId: string): void {
    this.sessions.clear();
    for (const session of sessions) this.sessions.set(session.id, { ...session, engineId: session.engineId ?? DEFAULT_AGENT_ENGINE });
    this.activeSessionId = this.sessions.has(activeSessionId) ? activeSessionId : sessions[0]?.id ?? "";
  }

  /** Stage membership and focus independently; in-flight runs retain their session objects. */
  fork(): SessionCatalog {
    const draft = new SessionCatalog();
    for (const [id, session] of this.sessions) draft.sessions.set(id, session);
    draft.activeSessionId = this.activeSessionId;
    return draft;
  }

  changesFrom(previous: SessionCatalog): SessionCatalogChange {
    return {
      productVersion: PRODUCT_VERSION, activeSessionId: this.activeSessionId,
      added: this.values().filter(s => !previous.has(s.id)).map(s => persistedSession(s)),
      removed: previous.values().filter(s => !this.has(s.id)).map(s => s.id),
    };
  }

  get confirmationPending(): boolean { return this.unconfirmed !== undefined; }

  async confirmChanges(store: RuntimePersistence): Promise<SessionCatalog | undefined> {
    const candidate = this.unconfirmed;
    if (!candidate) return;
    const saved = store.readCatalogIdentity ? await store.readCatalogIdentity() : await store.load().then(snapshot =>
      snapshot && {activeSessionId: snapshot.application.activeSessionId, sessionIds: snapshot.application.sessions.map(s => s.id)});
    const committed = candidate.matches(saved);
    if (!committed && !this.matches(saved)) throw new Error("会话目录与提交前后的记录均不一致。");
    this.unconfirmed = undefined;
    return committed ? candidate : undefined;
  }

  private matches(saved: StoredCatalogIdentity | null): boolean {
    if (!saved) return this.size === 0;
    return saved.activeSessionId === this.activeSessionId && saved.sessionIds.length === this.size
      && saved.sessionIds.every(id => this.has(id));
  }

  async saveDraft(store: RuntimePersistence, candidate: SessionCatalog, change: SessionCatalogChange): Promise<void> {
    try {
      if (store.commitCatalog) await store.commitCatalog(change);
      else await store.saveSnapshot(candidate.persisted());
    } catch (error) {
      // Preserve both possible outcomes until the sole writer can read the committed directory.
      this.unconfirmed = candidate;
      const confirmed = await this.confirmChanges(store).catch(() => undefined);
      if (!confirmed) throw error;
    }
  }

  import(incoming: SessionSnapshot[]): number {
    const before = this.size;
    for (const source of incoming) {
      if (!source?.id || this.has(source.id)) continue;
      const session = cloneOptionalJson(source);
      session.engineId ??= DEFAULT_AGENT_ENGINE;
      delete session.activeRunId;
      delete session.activeRunIds;
      session.status = session.queue.length ? "queued" : session.waitingFor ? "waiting" : "idle";
      this.sessions.set(session.id, session);
      this.activeSessionId ||= session.id;
    }
    return this.size - before;
  }

  create(
    workingDirectory: string,
    now: number,
    projectAccess?: SessionSnapshot["projectAccess"],
    engineId: AgentEngineId = DEFAULT_AGENT_ENGINE,
    reservedId?: string,
  ): SessionSnapshot {
    const existing = reservedId && this.sessions.get(reservedId);
    if (existing) {
      if (existing.engineId !== engineId || existing.workingDirectory !== workingDirectory
          || Boolean(existing.projectAccess?.enabled) !== Boolean(projectAccess?.enabled)) {
        throw new Error("预留会话与已保存的引擎或项目身份不一致。");
      }
      return existing;
    }
    const session = createSessionSnapshot(workingDirectory, now, "demo-default", "auto", projectAccess, engineId, reservedId);
    this.sessions.set(session.id, session);
    this.activeSessionId = session.id;
    return session;
  }

  get(sessionId: string): SessionSnapshot | undefined {
    return this.sessions.get(sessionId);
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  setActive(sessionId: string): boolean {
    if (!this.sessions.has(sessionId)) return false;
    this.activeSessionId = sessionId;
    return true;
  }

  remove(sessionId: string): boolean {
    const removed = this.sessions.delete(sessionId);
    if (!removed) return false;
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = this.sorted()[0]?.id ?? "";
    }
    return true;
  }

  getActiveSessionId(): string {
    return this.activeSessionId;
  }

  sorted(): SessionSnapshot[] {
    return [...this.sessions.values()].sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      return right.updatedAt - left.updatedAt;
    });
  }

  values(): SessionSnapshot[] {
    return [...this.sessions.values()];
  }

  persisted(projected?: SessionSnapshot, scope?: RuntimePersistence["eventSnapshotScope"]): PersistedApplication {
    const rows = projected && scope === "owner" ? [projected] : this.values();
    const sessions = rows.map(session => {
      const source = session.id === projected?.id ? projected : session;
      const fields = persistedSession(source);
      return projected ? fields : cloneOptionalJson(fields);
    });
    return {schemaVersion: 3, productVersion: PRODUCT_VERSION, activeSessionId: this.activeSessionId, sessions};
  }

  get size(): number {
    return this.sessions.size;
  }
}


function persistedSession(session: SessionSnapshot) {
  const {events: _journal, ...fields} = session;
  return fields;
}
