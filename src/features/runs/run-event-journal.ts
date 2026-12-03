import type { RuntimeEvent, RuntimeEventType, SessionSnapshot } from "../../core/contracts";
import type { RuntimeCommitReceipt, RuntimePersistence } from "../../core/ports";
import { sessionAgentEngine } from "../../core/agent-engine-contracts";
import { engineScopedId } from "../../core/engine-identity";
import { newId } from "../../core/ids";
import { cloneOptionalJson } from "../../core/json-snapshot";
import { normalizeRuntimeEvent } from "../../core/runtime-event-identity";
import { runtimeErrorEnvelope, type RuntimeErrorEnvelope } from "../../core/runtime-error-contracts";
import type { SessionCatalog } from "../sessions/session-catalog";
import { applyRuntimeEvent } from "../sessions/session-reducer";

export interface PendingRunEnd {
  terminal: RuntimeEvent;
  uncertain?: RuntimeEvent;
}

function matchesEvent(saved: RuntimeEvent, attempted: RuntimeEvent): boolean {
  return saved.id === attempted.id && saved.engineId === attempted.engineId && saved.sessionId === attempted.sessionId
    && saved.turnId === attempted.turnId && saved.type === attempted.type;
}

function isTerminal(event: RuntimeEvent): boolean {
  return event.type === "run.completed" || event.type === "run.cancelled" || event.type === "run.failed";
}

export class EventCommitError extends Error {
  constructor(readonly envelope: RuntimeErrorEnvelope, readonly confirmedAbsent: boolean, readonly event: RuntimeEvent) {
    super(envelope.message);
  }
}

/** Writes and confirms event receipts while Runtime holds its serial persistence writer. */
export class RunEventJournal {
  constructor(private readonly store: RuntimePersistence,
              private readonly currentCatalog: () => SessionCatalog,
              private readonly now: () => number) {}

  event(session: SessionSnapshot, type: RuntimeEventType, payload: unknown): RuntimeEvent {
    const engineId = sessionAgentEngine(session.engineId);
    return normalizeRuntimeEvent({
      id: engineScopedId(engineId, "event", newId("event")), sessionId:session.id, type, timestamp:this.now(), payload,
    }, engineId, session.id);
  }

  async commit(session: SessionSnapshot, event: RuntimeEvent, catalog = this.currentCatalog()): Promise<RuntimeCommitReceipt> {
    const store = this.store;
    try {
      const delta = ["message.delta", "thinking.delta", "provider.activity", "turn.usage.updated"].includes(event.type);
      if (delta && store.commitDeltaEvent) return await store.commitDeltaEvent(event);
      const projected = cloneOptionalJson({ ...session, events: [] as RuntimeEvent[] });
      applyRuntimeEvent(projected, event);
      return await store.commitEvent(event, catalog.persisted(projected, store.eventSnapshotScope));
    } catch (error) {
      // An acknowledgement can be lost after the atomic transaction. Read the
      // exact receipt under the same writer before reducing or notifying anyone.
      let confirmedAbsent = false;
      if (store.readCommittedEvent) {
        try {
          const saved = await store.readCommittedEvent(event.id);
          if (saved && matchesEvent(saved, event)) {
            return { event: saved, duplicate: false };
          }
          confirmedAbsent = !saved;
        } catch { /* An unavailable receipt preserves the original commit error. */ }
      }
      const envelope = runtimeErrorEnvelope(error, {
        code: "RUNTIME_EVENT_COMMIT_FAILED",
        phase: "persistence",
        retryable: false,
        engineId: sessionAgentEngine(session.engineId),
        sessionId: session.id,
        ...(event.turnId ? { turnId: event.turnId } : {}),
        ...(event.itemId ? { itemId: event.itemId } : {}),
      });
      throw new EventCommitError(envelope, confirmedAbsent, event);
    }
  }

  pendingEnd(session: SessionSnapshot, runId: string, error: unknown, cancelled = false): PendingRunEnd {
    const attempted = error instanceof EventCommitError && error.event.turnId === runId && error.event.sessionId === session.id
      ? error.event : undefined;
    // An error in a post-stop hook can arrive after the real terminal event.
    for (let i = session.events.length - 1; i >= 0; i--) {
      const event = session.events[i];
      if (event.turnId === runId && isTerminal(event)) return {terminal: event};
    }
    if (attempted && isTerminal(attempted)) return {terminal: attempted};
    const engineId = sessionAgentEngine(session.engineId);
    const terminal = cancelled ? this.event(session, "run.cancelled", {runId}) : this.event(session, "run.failed", {runId, activity: {
      id: engineScopedId(engineId, "item", newId("error")), kind: "error", status: "failed", createdAt: this.now(),
      title: "运行记录未能保存", detail: "执行已停止，请核对已有正文和工具结果。", runId, sessionId: session.id, engineId,
    }});
    return {terminal, uncertain: error instanceof EventCommitError && !error.confirmedAbsent ? attempted : undefined};
  }

  async confirmEnd(session: SessionSnapshot, end: PendingRunEnd, publish: (receipt: RuntimeCommitReceipt) => void) {
    if (end.uncertain) {
      const attempted = end.uncertain;
      const saved = this.store.readCommittedEvent ? await this.store.readCommittedEvent(attempted.id)
        : (await this.store.load())?.events.find(e => e.id === attempted.id);
      if (saved) {
        if (!matchesEvent(saved, attempted)) throw new Error("运行事件的归属无法确认。");
        publish({event: saved, duplicate: false});
      }
    }
    // Reuse the same event ID to recover a lost reply or insert only the missing outcome.
    const {event} = await this.commit(session, end.terminal);
    if (!matchesEvent(event, end.terminal)) throw new Error("运行结束记录的归属无法确认。");
    publish({event, duplicate:false});
    if (event.type === "run.completed") return "completed";
    if (event.type === "run.cancelled") return "cancelled";
    return "failed";
  }
}
