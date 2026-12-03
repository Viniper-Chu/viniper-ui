import { SerialOperations } from "../../core/serial-operations";
import { WorkflowSlots } from "./workflow-slots";
import { errorMessage } from "../../core/runtime-error-contracts";
import { cloneJson } from "../../core/json-snapshot";
import { newId } from "../../core/ids";
import { PermissionPolicy } from "../permissions/permission-policy";
import { CoordinationEnvelope } from "../../core/coordination-contracts";
import { RunCompletion } from "../../core/contracts";
import { SubagentPersistence, SubagentReceipt, SubagentRequest, SubagentSnapshot, WorkflowRuntimePort } from "../../core/workflow-contracts";

export interface SubagentCoordinationPort {
  delegateTask(
    sourceSessionId: string,
    targetSessionId: string,
    body: string,
    onEnvelope?: (envelope: CoordinationEnvelope) => void | Promise<void>,
  ): Promise<CoordinationEnvelope>;
}

export interface SubagentServiceOptions {
  coordination: SubagentCoordinationPort;
  runtime: WorkflowRuntimePort;
  permission: PermissionPolicy;
  maxConcurrent?: number;
  now?: () => number;
  persistence?: SubagentPersistence;
}

interface PendingSubagent {
  receipt: SubagentReceipt;
  envelopeId: string;
  runId?: string;
  controller: AbortController;
  resolve: (receipt: SubagentReceipt) => void;
  earlyCompletion?: RunCompletion;
  stopped?: Promise<void>;
  finished?: Promise<SubagentReceipt>;
}

export class SubagentService {
  private readonly now: () => number;
  private readonly slots: WorkflowSlots;
  private readonly active = new Map<string, PendingSubagent>();
  private readonly recent: SubagentReceipt[] = [];
  private unsubscribe?: () => void;
  private readonly shutdown = new AbortController();
  private readonly writes = new SerialOperations();

  constructor(private readonly options: SubagentServiceOptions) {
    this.now = options.now ?? Date.now;
    this.slots = new WorkflowSlots(options.maxConcurrent, "子 Agent等待已取消。");
    this.unsubscribe = options.runtime.onRunCompleted((completion) => this.onCompletion(completion));
  }

  async initialize(): Promise<void> {
    const restored = await this.options.persistence?.load();
    if (!restored) return;
    this.recent.push(...restored.recent.map(cloneJson));
    for (const receipt of restored.active) {
      this.recent.push(this.finish(receipt, "failed", "应用重启中断了此子 Agent；可重新发起。"));
    }
    while (this.recent.length > 20) this.recent.shift();
    await this.persist();
  }

  async spawn(input: SubagentRequest): Promise<SubagentReceipt> {
    const receipt: SubagentReceipt = {
      id: newId("subagent"),
      parentSessionId: input.parentSessionId,
      targetSessionId: input.targetSessionId,
      status: "queued",
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    const controller = new AbortController();
    const signals = [controller.signal, this.shutdown.signal];
    if (input.signal) signals.push(input.signal);
    const signal = AbortSignal.any(signals);
    let settle!: (result: SubagentReceipt) => void;
    const completion = new Promise<SubagentReceipt>(resolve => { settle = resolve; });
    const pending: PendingSubagent = { receipt, envelopeId: "", controller, resolve: settle };
    this.active.set(receipt.id, pending);
    pending.finished = this.runRequest(pending, input, signal, completion);
    return pending.finished;
  }

  private async runRequest(pending: PendingSubagent, input: SubagentRequest, signal: AbortSignal, completion: Promise<SubagentReceipt>): Promise<SubagentReceipt> {
    const { receipt } = pending;
    let release: (() => void) | undefined;
    let result: SubagentReceipt | undefined;
    const stop = () => { void this.stopRun(pending).catch(() => {}); };
    signal.addEventListener("abort", stop, { once: true });
    try {
      await this.persist();
      signal.throwIfAborted();
      const authorization = this.options.permission.begin({
        sessionId: input.parentSessionId,
        runId: receipt.id,
        permissionMode: input.permissionMode,
        tool: { id: receipt.id, name: "subagent.delegate", summary: input.prompt, readOnly: false, scope: "computer" },
        signal,
      });
      const resolution = await authorization.resolution;
      signal.throwIfAborted();
      if (!resolution.allowed) {
        result = this.finish(receipt, "rejected", resolution.message);
      } else {
        release = await this.slots.acquire(signal);
        signal.throwIfAborted();
        receipt.status = "running";
        receipt.updatedAt = this.now();
        await this.persist();
        signal.throwIfAborted();
        try {
          await this.dispatch(pending, input, signal);
          result = await completion;
        } catch (error) {
          if (signal.aborted) throw error;
          result = this.finish(receipt, "failed", errorMessage(error));
        }
      }
      return result;
    } catch (error) {
      if (!signal.aborted) throw error;
      result = this.finish(receipt, "cancelled", "子 Agent 已取消。");
      return result;
    } finally {
      signal.removeEventListener("abort", stop);
      this.active.delete(receipt.id);
      if (result) {
        this.recent.push(cloneJson(result));
        if (this.recent.length > 20) this.recent.shift();
      }
      const saved = this.persist();
      release?.();
      await saved;
    }
  }

  async cancel(id: string): Promise<boolean> {
    const pending = this.active.get(id);
    if (!pending) return false;
    pending.controller.abort();
    await this.stopRun(pending);
    return true;
  }

  private async stopRun(pending: PendingSubagent): Promise<void> {
    if (!pending.runId) return;
    pending.stopped ??= this.options.runtime.cancelRun(pending.runId).then(() => {
      pending.resolve(this.finish(pending.receipt, "cancelled", "子 Agent 已取消。"));
    }, error => {
      pending.resolve(this.finish(pending.receipt, "failed", errorMessage(error)));
      throw error;
    });
    await pending.stopped;
  }

  snapshot(): SubagentSnapshot {
    return { maxConcurrent: this.slots.limit, active: [...this.active.values()].map((item) => cloneJson(item.receipt)), recent: this.recent.map(cloneJson) };
  }

  async dispose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.shutdown.abort();
    await Promise.all([...this.active.values()].map(request => request.finished));
  }

  private async dispatch(pending: PendingSubagent, input: SubagentRequest, signal: AbortSignal): Promise<void> {
    const envelope = await this.options.coordination.delegateTask(
      input.parentSessionId,
      input.targetSessionId,
      input.prompt,
      (created) => {
        pending.envelopeId = created.id;
        pending.receipt.updatedAt = this.now();
      },
    );
    pending.envelopeId = envelope.id;
    pending.runId = pending.earlyCompletion?.runId
      ?? this.options.runtime.listRuns(input.targetSessionId).find((run) => run.origin.envelopeId === envelope.id)?.runId;
    pending.receipt.runId = pending.runId;
    pending.receipt.updatedAt = this.now();
    if (signal.aborted) {
      await this.stopRun(pending);
      pending.resolve(this.finish(pending.receipt, "cancelled", "子 Agent 已取消。"));
      return;
    }
    if (pending.earlyCompletion) {
      this.resolveCompletion(pending, pending.earlyCompletion);
      return;
    }
    const terminal = this.options.runtime.listRuns(input.targetSessionId).find((run) => run.runId === pending.runId)?.status;
    if (terminal === "cancelled") pending.resolve(this.finish(pending.receipt, "cancelled", "子 Agent 已取消。"));
  }

  private onCompletion(completion: RunCompletion): void {
    const pending = [...this.active.values()].find((item) => item.envelopeId === completion.origin.envelopeId || item.runId === completion.runId);
    if (!pending) return;
    if (!pending.runId) {
      pending.earlyCompletion = completion;
      return;
    }
    this.resolveCompletion(pending, completion);
  }

  private resolveCompletion(pending: PendingSubagent, completion: RunCompletion): void {
    const status = completion.status === "completed" ? "completed" : completion.status === "cancelled" ? "cancelled" : "failed";
    pending.resolve(this.finish(pending.receipt, status, status === "completed" ? undefined : `子 Agent ${status === "cancelled" ? "已取消" : "执行失败"}。`, completion.assistantText));
  }

  private finish(receipt: SubagentReceipt, status: SubagentReceipt["status"], error?: string, output?: string): SubagentReceipt {
    return { ...receipt, status, ...(error ? { error } : {}), ...(output ? { output } : {}), updatedAt: this.now() };
  }

  private persist(): Promise<void> {
    const store = this.options.persistence;
    if (!store) return Promise.resolve();
    const snapshot = this.snapshot();
    return this.writes.run(() => store.save(snapshot));
  }
}
