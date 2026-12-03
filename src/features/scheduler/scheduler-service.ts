import { isDeepStrictEqual } from "node:util";
import { ScheduleHistory } from "./schedule-history";
import { missedOccurrences, nextOccurrence, previewScheduleOccurrences, systemTimeZone, validatePattern } from "./schedule-calendar";
import { SerialOperations } from "../../core/serial-operations";
import { errorMessage } from "../../core/runtime-error-contracts";
import { cloneJson } from "../../core/json-snapshot";
import { AgentIntent, SessionSnapshot } from "../../core/contracts";
import { newId } from "../../core/ids";
import { SchedulerPersistence } from "../../core/ports";
import {
  ScheduleDefinition,
  ScheduleDraft,
  ScheduleHistoryRecord,
  SchedulerSnapshot,
} from "../../core/scheduler-contracts";

type ScheduleSession = Pick<SessionSnapshot, "id" | "selectedModel" | "permissionMode">;

export interface SchedulerRuntimePort {
  getSessionRoute(sessionId: string): ScheduleSession | undefined;
  createSession(workingDirectory?: string): Promise<ScheduleSession>;
  send(intent: AgentIntent): Promise<{ accepted: boolean; queued: boolean; reason?: string }>;
  hasActiveScheduleRun?(scheduleId: string): boolean;
}

export interface SchedulerClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type SchedulerListener = (snapshot: SchedulerSnapshot) => void;

const SYSTEM_CLOCK: SchedulerClock = {
  now: Date.now,
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

type ScheduleContent = Pick<ScheduleDraft, "name" | "prompt" | "schedule">;

export class ScheduleEditConflict extends Error {}

function sameContent(row: ScheduleDefinition, content: ScheduleContent): boolean {
  return row.name === content.name && row.prompt === content.prompt && isDeepStrictEqual(row.schedule, content.schedule);
}

export function scheduleSubmissionId(key: string): string {
  if (!/^[a-f0-9]{32}$/.test(key)) throw new Error("定时任务提交标识无效。");
  return `schedule-request-${key}`;
}

export class SchedulerService {
  private readonly definitions = new Map<string, ScheduleDefinition>();
  private history = new ScheduleHistory();
  private readonly listeners = new Set<SchedulerListener>();
  private readonly operations = new SerialOperations();
  private timer?: unknown;
  private closing = false;
  private timerError?: string;

  constructor(
    private readonly persistence: SchedulerPersistence,
    private readonly runtime: SchedulerRuntimePort,
    private readonly defaultWorkingDirectory: string,
    private readonly clock: SchedulerClock = SYSTEM_CLOCK,
    private readonly externalDispatch = false,
  ) {}

  initialize(): Promise<void> {
    return this.admit(async () => {
      const saved = await this.persistence.loadSchedules(ScheduleHistory.limit);
      const now = this.clock.now();
      this.definitions.clear();
      this.history = new ScheduleHistory(saved.history);
      const changes: ScheduleDefinition[] = [], records: ScheduleHistoryRecord[] = [];
      for (const original of saved.definitions) {
        this.definitions.set(original.id, original);
        let row = original;
        if (row.claimId) {
          records.push(this.missingReceipt(row, now));
          row = { ...row, claimId: undefined };
        }
        if ((row.schedule.kind === "daily" || row.schedule.kind === "weekly") && !row.schedule.timeZone) {
          row = { ...row, schedule: { ...row.schedule, timeZone: systemTimeZone() }, importedTimeZone: true,
            status: row.enabled ? "imported-timezone" : row.status };
        }
        if (row.enabled && row.nextRunAt === undefined) row = { ...row, nextRunAt: nextOccurrence(row.schedule, now, row) };
        if (row !== original) changes.push(row);
      }
      await this.commit(changes, records);
      for (const row of this.due(now)) {
        if (this.closing) break;
        if (this.externalDispatch) {
          const next = this.advance(row, now);
          await this.commit([next], [{ id: newId("schedule-history"), scheduleId: row.id, triggeredAt: now,
            source: "recovery", status: "pending", detail: "应用离线期间错过的执行时刻已跳过，后续按计划运行。" }]);
        } else await this.dispatch(row, "recovery", missedOccurrences(row.schedule, row.nextRunAt!, now));
      }
      this.armTimer();
      this.publish();
    });
  }

  dispose(): Promise<void> {
    this.closing = true;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    return this.operations.settled();
  }

  private admit<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("调度服务已关闭。"));
    return this.operations.run(operation);
  }

  private async commit(changes: ScheduleDefinition[], records: ScheduleHistoryRecord[] = [], replacedId?: string): Promise<void> {
    const updates = new Map(changes.map(row => [row.id, row]));
    for (const [id, row] of this.definitions) {
      const current = updates.get(id) ?? row;
      if (current.status === "deleted" || current.status === "project-invalid" && !current.enabled) continue;
      if (current.target.kind === "existing-session" && !this.runtime.getSessionRoute(current.target.sessionId)) {
        updates.set(id, { ...current, enabled: false, status: "project-invalid", nextRunAt: undefined, overlapPending: false });
      }
    }
    if (!updates.size && !records.length) return;
    await this.persistence.commitScheduleChanges([...updates.values()], records);
    for (const row of updates.values()) this.definitions.set(row.id, row);
    for (const record of records) this.history.record(record, record.id === replacedId);
    this.armTimer();
    this.publish();
  }

  private due(now: number): ScheduleDefinition[] {
    return [...this.definitions.values()].filter(row => row.enabled && row.status !== "deleted" && row.nextRunAt !== undefined && row.nextRunAt <= now);
  }

  private advance(row: ScheduleDefinition, now: number): ScheduleDefinition {
    const enabled = row.enabled && row.schedule.kind !== "once";
    return { ...row, enabled, updatedAt: now,
      status: enabled ? "active" : "paused", overlapPending: false,
      nextRunAt: enabled ? nextOccurrence(row.schedule, now, row) : undefined };
  }

  private missingReceipt(row: ScheduleDefinition, now: number): ScheduleHistoryRecord {
    return { id: row.claimId!, scheduleId: row.id, triggeredAt: row.lastRunAt ?? now, source: "recovery",
      status: "unknown", detail: "上一次任务已领取，执行结果尚未确认。" };
  }

  private async reserve(rows: ScheduleDefinition[], now: number): Promise<ScheduleDefinition[]> {
    if (!rows.length) return [];
    const claimed = rows.map(row => ({ ...this.advance(row, now), lastRunAt: now, claimId: newId("schedule-history"), overlapPending: row.overlapPending ?? false }));
    await this.commit(claimed, rows.filter(row => row.claimId).map(row => this.missingReceipt(row, now)));
    return claimed;
  }

  claimDue(): Promise<ScheduleDefinition[]> {
    if (this.closing) return Promise.resolve([]);
    return this.admit(async () => {
      if (this.closing) return [];
      if (!this.externalDispatch) throw new Error("此调度器由 Runtime 自动执行");
      await this.commit([]); // Reconcile removed target sessions before claiming.
      const now = this.clock.now();
      return cloneJson(await this.reserve(this.due(now), now));
    });
  }

  recordExternal(id: string, accepted: boolean, detail: string, claimId?: string): Promise<void> {
    return this.admit(async () => {
      const row = this.definitions.get(id);
      const occurrence = claimId ?? row?.claimId;
      const previous = occurrence
        ? this.history.occurrence(occurrence) ?? await this.persistence.loadScheduleOccurrence(occurrence)
        : undefined;
      const current = row && occurrence && row.claimId === occurrence ? row : undefined;
      if (previous && (previous.scheduleId !== id || previous.status !== "unknown")) return;
      if (claimId && !current && !previous) return;
      const record: ScheduleHistoryRecord = {
        id: occurrence ?? newId("schedule-history"),
        scheduleId: id,
        triggeredAt: previous?.triggeredAt ?? current?.lastRunAt ?? this.clock.now(),
        source: "timer",
        status: accepted ? "accepted" : "failed",
        detail,
      };
      await this.commit(current ? [{ ...current, claimId: undefined, overlapPending: false }] : [], [record], previous?.id);
    });
  }

  deferExternal(id: string, claimId?: string): Promise<void> {
    return this.admit(async () => {
      const row = this.definitions.get(id);
      if (!row?.claimId || (claimId && row.claimId !== claimId) || row.status === "deleted" || row.status === "project-invalid") return;
      const now = this.clock.now();
      const pending = { ...row, enabled: true, overlapPending: true, status: "overlap-pending" as const,
        claimId: undefined, nextRunAt: now + 10_000 };
      await this.commit([pending], row.overlapPending ? [] : [{ id: row.claimId, scheduleId: id, triggeredAt: now,
        source: "timer", status: "pending", detail: "会话忙碌，本次任务等待空闲后执行一次。" }]);
    });
  }

  validateDraft(draft: ScheduleContent): void {
    if (!draft.name.trim() || !draft.prompt.trim()) throw new Error("自动任务名称和内容不能为空。");
    validatePattern(draft.schedule);
  }

  submitted(key: string): ScheduleDefinition | undefined {
    const existing = this.definitions.get(scheduleSubmissionId(key));
    return existing && cloneJson(existing);
  }

  create(input: ScheduleDraft, submissionId?: string): Promise<ScheduleDefinition> {
    const draft = cloneJson(input);
    return this.admit(async () => {
      const prior = submissionId === undefined ? undefined : this.submitted(submissionId);
      if (prior) {
        if (prior.target.kind !== "existing-session" || draft.target.kind !== "existing-session" ||
            prior.target.sessionId !== draft.target.sessionId) throw new Error("提交标识已属于其他会话。");
        if (prior.status === "deleted") throw new Error("原定时任务已移除，请重新创建。");
        return prior;
      }
      this.validateDraft(draft);
      if (draft.target.kind === "existing-session" && !this.runtime.getSessionRoute(draft.target.sessionId)) throw new Error("目标会话已不存在，请选择现有会话。");
      const now = this.clock.now();
      const row: ScheduleDefinition = { id: submissionId ? scheduleSubmissionId(submissionId) : newId("schedule"), name: draft.name.trim(), prompt: draft.prompt.trim(),
        schedule: draft.schedule, target: draft.target,
        modelSelection: draft.modelSelection ?? { mode: "inherit" }, enabled: true, status: "active", createdAt: now, updatedAt: now,
        nextRunAt: nextOccurrence(draft.schedule, now) };
      await this.commit([row]);
      return cloneJson(row);
    });
  }

  update(id: string, input: ScheduleContent, original?: ScheduleContent): Promise<boolean> {
    const edit = cloneJson(input);
    const expected = original === undefined ? undefined : cloneJson(original);
    return this.admit(async () => {
      const row = this.definitions.get(id);
      if (!row || row.status === "deleted") return false;
      this.validateDraft(edit);
      edit.name = edit.name.trim();
      edit.prompt = edit.prompt.trim();
      if (sameContent(row, edit)) return true;
      if (expected !== undefined && (!expected || !sameContent(row, expected))) throw new ScheduleEditConflict();
      const now = this.clock.now();
      await this.commit([{ ...row, name: edit.name, prompt: edit.prompt, schedule: edit.schedule, updatedAt: now,
        claimId: undefined, overlapPending: false, nextRunAt: row.enabled ? nextOccurrence(edit.schedule, now) : undefined }],
        row.claimId ? [this.missingReceipt(row, now)] : []);
      return true;
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<boolean> { return this.changeState(id, enabled ? "active" : "paused"); }
  delete(id: string): Promise<boolean> { return this.changeState(id, "deleted"); }
  restore(id: string): Promise<boolean> { return this.changeState(id, "active", true); }

  private changeState(id: string, status: "active" | "paused" | "deleted", restoring = false): Promise<boolean> {
    return this.admit(async () => {
      const row = this.definitions.get(id);
      if (!row || (restoring && row.status !== "deleted") || (!restoring && row.status === "deleted" && status !== "deleted")) return false;
      const enabled = status === "active";
      if (enabled && row.target.kind === "existing-session" && !this.runtime.getSessionRoute(row.target.sessionId)) return false;
      const now = this.clock.now();
      await this.commit([{ ...row, enabled, status, updatedAt: now, deletedAt: status === "deleted" ? now : undefined,
        claimId: undefined, overlapPending: false, nextRunAt: enabled ? nextOccurrence(row.schedule, now, row) : undefined }],
        row.claimId ? [this.missingReceipt(row, now)] : []);
      return true;
    });
  }

  runNow(id: string): Promise<boolean> {
    return this.admit(async () => {
      const row = this.definitions.get(id);
      if (!row || row.status === "deleted" || this.closing) return false;
      await this.dispatch(row, "manual", 1);
      return true;
    });
  }

  subscribe(listener: SchedulerListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  snapshot(historyScope: "recent" | "by-schedule" | {scheduleId: string} = "recent"): SchedulerSnapshot {
    const definitions = [...this.definitions.values()].sort((left, right) => left.createdAt - right.createdAt);
    const focused = typeof historyScope === "object";
    const previewRows = focused ? definitions.filter(row => row.id === historyScope.scheduleId) : definitions;
    return cloneJson({
      runtimeScope: "application-runtime" as const,
      ...(this.timerError ? { lastError: this.timerError } : {}),
      definitions,
      history: historyScope === "by-schedule"
        ? definitions.filter(row => row.status !== "deleted").flatMap(row => this.history.recent(row.id))
        : this.history.recent(focused ? historyScope.scheduleId : undefined),
      previews: Object.fromEntries(previewRows.map(row => [row.id, previewScheduleOccurrences(row, 3)])),
    });
  }

  private armTimer(): void {
    if (this.externalDispatch || this.closing) return;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    let next = Infinity;
    for (const row of this.definitions.values()) if (row.enabled && row.nextRunAt !== undefined) next = Math.min(next, row.nextRunAt);
    if (!Number.isFinite(next)) return;
    const handle = this.clock.setTimeout(() => {
      if (this.closing || this.timer !== handle) return;
      this.timer = undefined;
      void this.admit(async () => {
        const now = this.clock.now();
        for (const row of this.due(now)) {
          if (this.closing) break;
          await this.dispatch(row, "timer", missedOccurrences(row.schedule, row.nextRunAt!, now));
        }
        this.timerError = undefined;
        this.armTimer();
      }).catch(error => { this.timerError = errorMessage(error); this.publish(); });
    }, Math.max(0, Math.min(next - this.clock.now(), 2_147_000_000)));
    this.timer = handle;
  }

  private async dispatch(row: ScheduleDefinition, source: ScheduleHistoryRecord["source"], missedCount: number): Promise<void> {
    const now = this.clock.now();
    if (this.runtime.hasActiveScheduleRun?.(row.id)) {
      await this.commit([{ ...row, overlapPending: true, status: "overlap-pending", nextRunAt: now + 1000 }],
        row.overlapPending ? [] : [{ id: newId("schedule-history"), scheduleId: row.id, triggeredAt: now,
          source, status: "pending", detail: "同一计划已有运行，已合并为一次待补跑。", missedCount }]);
      return;
    }
    const [claimed] = await this.reserve([row], now);
    let session: ScheduleSession | undefined;
    let accepted = false;
    let detail = "目标会话不存在。";
    try {
      if (!this.closing) session = row.target.kind === "existing-session" ? this.runtime.getSessionRoute(row.target.sessionId)
        : await this.runtime.createSession(row.target.workingDirectory ?? this.defaultWorkingDirectory);
      if (this.closing) detail = "应用正在退出，本次未执行。";
      else if (session) {
        const result = await this.runtime.send({ sessionId: session.id, text: row.prompt, attachments: [],
          selectedModel: session.selectedModel, permissionMode: session.permissionMode, origin: { kind: "scheduler", scheduleId: row.id },
          ...(row.modelSelection && row.modelSelection.mode !== "inherit" ? { routing: cloneJson(row.modelSelection) } : {}) });
        accepted = result.accepted;
        detail = accepted ? result.queued ? "已进入目标会话队列。" : "已进入 Agent Runtime。" : `未进入 Agent Runtime：${result.reason ?? "未知原因"}`;
      }
    } catch (error) { detail = errorMessage(error); }
    const final = { ...claimed, claimId: undefined, overlapPending: false };
    if (final.enabled && !accepted && /权限|批准|approval/iu.test(detail)) final.status = "waiting-permission";
    else if (final.enabled && !accepted && /项目|project|目录/iu.test(detail)) final.status = "project-invalid";
    await this.commit([final], [{ id: claimed.claimId!, scheduleId: row.id, sessionId: session?.id,
      triggeredAt: now, source, status: accepted ? "accepted" : "failed", detail, missedCount }]);
  }

  private publish(): void {
    if (!this.listeners.size) return;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
}
