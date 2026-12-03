import { SerialOperations } from "../../core/serial-operations";
import type { RunCompletion } from "../../core/contracts";
import { WorkflowSlots } from "./workflow-slots";
import { errorMessage } from "../../core/runtime-error-contracts";
import { cloneJson } from "../../core/json-snapshot";
import { newId } from "../../core/ids";
import {
  WorkflowDefinition,
  WorkflowPersistence,
  WorkflowRunInput,
  WorkflowRunSnapshot,
  WorkflowSnapshot,
  WorkflowStepSnapshot,
  WorkflowRuntimePort,
} from "../../core/workflow-contracts";
import { PermissionPolicy } from "../permissions/permission-policy";
import { SubagentService } from "./subagent-service";
import { TokenLedger } from "../telemetry/token-ledger";

export interface WorkflowServiceOptions {
  runtime: WorkflowRuntimePort;
  subagents: SubagentService;
  permission: PermissionPolicy;
  persistence?: WorkflowPersistence;
  tokenLedger?: TokenLedger;
  captureArtifact?: (input: { sessionId: string; runId: string; text: string; isError: boolean }) => Promise<string | undefined>;
  maxConcurrent?: number;
  now?: () => number;
}

interface ActiveWorkflow {
  controller: AbortController;
  finished: Promise<void>;
}

const EMPTY_SNAPSHOT: WorkflowSnapshot = { revision: 0, definitions: [], runs: [] };

export class WorkflowService {
  private readonly now: () => number;
  private readonly slots: WorkflowSlots;
  private state: WorkflowSnapshot = cloneJson(EMPTY_SNAPSHOT);
  private readonly active = new Map<string, ActiveWorkflow>();
  private closing = false;
  private readonly writes = new SerialOperations();

  constructor(private readonly options: WorkflowServiceOptions) {
    this.now = options.now ?? Date.now;
    this.slots = new WorkflowSlots(options.maxConcurrent, "工作流等待已取消。");
  }

  async initialize(): Promise<void> {
    this.state = cloneJson(await this.options.persistence?.load() ?? EMPTY_SNAPSHOT);
    for (const run of this.state.runs) {
      if (!["running", "queued"].includes(run.status)) continue;
      run.status = "unknown";
      run.updatedAt = this.now();
      for (const step of run.steps) if (["running", "queued"].includes(step.status)) step.status = "unknown";
    }
    await this.persist();
  }

  async dispose(): Promise<void> {
    this.closing = true;
    const active = [...this.active.values()];
    for (const item of active) item.controller.abort();
    await Promise.all(active.map(item => item.finished));
    await this.writes.settled();
  }

  snapshot(): WorkflowSnapshot {
    return cloneJson(this.state);
  }

  async register(definition: WorkflowDefinition): Promise<WorkflowDefinition> {
    if (this.closing) throw new Error("工作流服务正在关闭。");
    const draft = cloneJson(definition);
    validateDefinition(draft);
    await this.saveDefinition(draft);
    return cloneJson(draft);
  }

  private saveDefinition(definition: WorkflowDefinition, starting?: WorkflowRunSnapshot): Promise<void> {
    return this.writes.run(async () => {
      const definitions = [...this.state.definitions];
      const index = definitions.findIndex(item => item.id === definition.id);
      if (index >= 0 && definitions[index].revision > definition.revision) throw new Error("WORKFLOW_REVISION_OLDER");
      if (index >= 0) definitions[index] = definition;
      else definitions.push(definition);
      const next = { revision: this.state.revision + 1, definitions, runs: starting ? [...this.state.runs, starting] : this.state.runs };
      await this.options.persistence?.save(cloneJson(next));
      this.state = next;
    });
  }

  async run(input: WorkflowRunInput): Promise<WorkflowRunSnapshot> {
    const owned = { ...input, definition: cloneJson(input.definition), input: cloneJson(input.input) };
    validateDefinition(owned.definition);
    return this.runOwned(createRun(owned.definition, owned.sessionId, this.now()), owned, false);
  }

  async cancel(id: string): Promise<boolean> {
    const active = this.active.get(id);
    if (!active) return false;
    active.controller.abort();
    await active.finished;
    return true;
  }

  async recover(id: string, decision?: "reconfirm"): Promise<WorkflowRunSnapshot> {
    const run = this.state.runs.find(item => item.id === id);
    const definition = run && this.state.definitions.find(item => item.id === run.workflowId && item.revision === run.workflowRevision);
    if (!run || !definition || run.status !== "unknown" || this.active.has(id)) throw new Error("WORKFLOW_RECOVERY_NOT_AVAILABLE");
    if (decision !== "reconfirm") throw new Error("WORKFLOW_RECOVERY_REQUIRES_REAUTHORIZATION");
    return this.runOwned(run, { definition, sessionId: run.sessionId, permissionMode: "auto", input: {} }, true);
  }

  private async runOwned(run: WorkflowRunSnapshot, input: WorkflowRunInput, recovering: boolean): Promise<WorkflowRunSnapshot> {
    if (this.closing) throw new Error("工作流服务正在关闭。");
    const controller = new AbortController();
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    this.active.set(run.id, { controller, finished });
    let release: (() => void) | undefined;
    try {
      if (!recovering) await this.saveDefinition(input.definition, run);
      try {
        signal.throwIfAborted();
        const authorization = this.options.permission.begin({
          sessionId: run.sessionId, runId: run.id, permissionMode: input.permissionMode, signal,
          tool: { id: run.id, name: recovering ? "workflow.recover" : "workflow.run",
            summary: recovering ? "恢复未知工作流步骤" : input.definition.name, readOnly: false, scope: "computer" },
        });
        const permission = await authorization.resolution;
        signal.throwIfAborted();
        if (permission.allowed) {
          release = await this.slots.acquire(signal);
          signal.throwIfAborted();
          run.status = "running";
          run.error = undefined;
          await this.persist();
          await this.execute(run, input, signal, recovering);
          signal.throwIfAborted();
          if (run.status === "running") run.status = "completed";
          if (!recovering) run.output = run.steps.filter(step => step.output).map(step => step.output).join("\n");
        } else {
          if (!recovering) run.status = "failed";
          run.error = permission.message;
        }
      } catch (error) {
        run.status = signal.aborted ? "cancelled" : "failed";
        run.error = signal.aborted ? "工作流已取消。" : errorMessage(error);
      }
      run.updatedAt = this.now();
      await this.persist();
      return cloneJson(run);
    } finally {
      release?.();
      this.active.delete(run.id);
      finish();
    }
  }

  private async execute(run: WorkflowRunSnapshot, input: WorkflowRunInput, signal: AbortSignal, recoveryOnly = false): Promise<void> {
    const definitionById = new Map(input.definition.steps.map((step) => [step.id, step]));
    const outputs = new Map<string, string>();
    const executeOne = async (step: WorkflowStepSnapshot, definition: WorkflowDefinition, promptOverride?: string): Promise<void> => {
      if (recoveryOnly && step.status === "completed") return;
      if (step.status === "completed" || step.status === "skipped") return;
      if (signal.aborted) throw new Error("工作流已取消。");
      const source = definitionById.get(step.id) ?? definition.steps.find((item) => item.id === step.id)!;
      step.status = "running";
      step.attempts += 1;
      const prompt = promptOverride ?? source.prompt;
      step.input = prompt;
      step.updatedAt = this.now();
      await this.persist();
      try {
        if (source.kind === "route") {
          const selected = selectRoute(source, input.input);
          if (!selected) throw new Error("工作流路由没有匹配分支。");
          step.selectedBranch = selected;
          step.output = selected;
        } else if (source.kind === "delegate" || run.mode === "orchestrator-workers") {
          const target = source.targetSessionId;
          if (!target) throw new Error("子 Agent 步骤缺少目标会话。");
          const receipt = await this.options.subagents.spawn({ parentSessionId: run.sessionId, targetSessionId: target, prompt: source.prompt, permissionMode: input.permissionMode, signal });
          if (receipt.status !== "completed") throw new Error(receipt.error ?? "子 Agent 未完成。");
          step.output = receipt.output ?? "";
        } else {
          const result = await this.runAgentStep(run, prompt, input.permissionMode, signal);
          step.runId = result.runId;
          step.output = result.output;
          run.usage.estimatedTokens += estimateTokens(result.output);
          const artifactId = await this.options.captureArtifact?.({ sessionId: run.sessionId, runId: run.id, text: result.output, isError: false });
          if (artifactId) run.artifactIds.push(artifactId);
          const telemetry = this.options.tokenLedger?.snapshot().sessions.find((item) => item.sessionId === run.sessionId)?.latestRun?.usage;
          if (telemetry) {
            run.usage.provider = telemetry.source === "provider" ? telemetry : run.usage.provider;
            run.usage.cacheRead = telemetry.cacheHitInput;
            run.usage.cacheMiss = telemetry.cacheMissInput;
          }
        }
        if (step.output !== undefined) outputs.set(step.id, step.output);
        step.status = "completed";
      } catch (error) {
        step.status = signal.aborted ? "cancelled" : "failed";
        step.error = errorMessage(error);
        throw error;
      } finally {
        step.updatedAt = this.now();
        await this.persist();
      }
    };
    if (run.mode === "routing") {
      const route = run.steps.find((step) => (definitionById.get(step.id)?.kind ?? step.kind) === "route");
      if (!route) throw new Error("routing 工作流缺少显式 route 步骤。");
      await executeOne(route, input.definition);
      const selected = route.selectedBranch;
      for (const step of run.steps) {
        if (step.id === route.id || step.id === selected) continue;
        if (step.status === "queued" || step.status === "unknown") step.status = "skipped";
      }
      const branch = selected && run.steps.find((step) => step.id === selected);
      if (!branch) throw new Error("工作流路由目标不存在。");
      await executeOne(branch, input.definition, `${definitionById.get(branch.id)?.prompt ?? ""}\n\n路由结果：${selected}`);
      return;
    }
    if (run.mode === "parallelisation") {
      const results = await Promise.allSettled(run.steps.map(step => executeOne(step, input.definition)));
      for (const result of results) if (result.status === "rejected") throw result.reason;
      return;
    }
    if (run.mode === "evaluator-optimiser") {
      const generator = run.steps.find((step) => definitionById.get(step.id)?.kind !== "evaluate");
      const evaluator = run.steps.find((step) => definitionById.get(step.id)?.kind === "evaluate");
      if (!generator || !evaluator) throw new Error("evaluator-optimiser 需要生成步骤和评估步骤。");
      await executeOne(generator, input.definition);
      await executeOne(evaluator, input.definition, `${definitionById.get(evaluator.id)?.prompt ?? "评估生成结果"}\n\n待评估结果：${generator.output ?? ""}`);
      const needsImprovement = !/(?:pass|通过|ok|无需改进)/iu.test(evaluator.output ?? "");
      const improvementId = definitionById.get(evaluator.id)?.improvementStepId;
      const improvement = improvementId ? run.steps.find((step) => step.id === improvementId) : run.steps.find((step) => step.id !== generator.id && step.id !== evaluator.id && definitionById.get(step.id)?.kind === "prompt");
      if (needsImprovement && improvement) {
        await executeOne(improvement, input.definition, `${definitionById.get(improvement.id)?.prompt ?? "改进结果"}\n\n原结果：${generator.output ?? ""}\n评估：${evaluator.output ?? ""}`);
      } else {
        for (const step of run.steps) if (step.id !== generator.id && step.id !== evaluator.id && step.status === "queued") step.status = "skipped";
      }
      return;
    }
    let previous = "";
    for (const step of run.steps) {
      const source = definitionById.get(step.id);
      const chainedPrompt = run.mode === "prompt-chaining" && previous
        ? `${source?.prompt ?? ""}\n\n上一步输出（工作流上下文）：${previous}`
        : source?.prompt;
      await executeOne(step, input.definition, chainedPrompt);
      previous = step.output ?? previous;
    }
  }

  private async runAgentStep(run: WorkflowRunSnapshot, prompt: string, permissionMode: WorkflowRunInput["permissionMode"], signal: AbortSignal): Promise<{ runId: string; output: string }> {
    const workflowDispatchId = newId("workflow-step");
    let receive!: (result: RunCompletion) => void;
    const completion = new Promise<RunCompletion>(resolve => { receive = resolve; });
    const detach = this.options.runtime.onRunCompleted(result => {
      if (result.sessionId === run.sessionId && result.origin.workflowRunId === run.id
          && result.origin.workflowDispatchId === workflowDispatchId) receive(result);
    });
    try {
      const sent = await this.options.runtime.send({
        sessionId: run.sessionId, text: prompt, attachments: [],
        selectedModel: this.options.runtime.getSession(run.sessionId)?.selectedModel ?? "demo-default",
        permissionMode, origin: { kind: "user", workflowRunId: run.id, workflowDispatchId },
      });
      if (!sent.accepted) throw new Error(sent.reason ?? "工作流 Agent 步骤未接受。");
      const result = await raceAbort(completion, signal, async () => {
        const child = sent.runId ?? this.options.runtime.listRuns(run.sessionId)
          .find(item => item.origin.workflowDispatchId === workflowDispatchId)?.runId;
        if (child) await this.options.runtime.cancelRun(child);
      });
      if (result.status !== "completed") throw new Error(`工作流 Agent 步骤${result.status === "cancelled" ? "已取消" : "失败"}。`);
      return { runId: result.runId, output: result.assistantText };
    } finally {
      detach();
    }
  }

  private persist(): Promise<void> {
    return this.writes.run(() => this.options.persistence?.save(cloneJson(this.state)));
  }
}

function createRun(definition: WorkflowDefinition, sessionId: string, now: number): WorkflowRunSnapshot {
  return {
    id: newId("workflow"),
    workflowId: definition.id,
    workflowRevision: definition.revision,
    sessionId,
    mode: definition.mode,
    status: "queued",
    steps: definition.steps.map((step) => ({ id: step.id, kind: step.kind, status: "queued", attempts: 0, updatedAt: now })),
    usage: { estimatedTokens: 0, cacheRead: null, cacheMiss: null },
    artifactIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

function validateDefinition(definition: WorkflowDefinition): void {
  if (!definition.id.trim() || !definition.steps.length) throw new Error("WORKFLOW_DEFINITION_INVALID");
  if (new Set(definition.steps.map((step) => step.id)).size !== definition.steps.length) throw new Error("WORKFLOW_STEP_DUPLICATE");
  if (definition.mode === "routing") {
    const route = definition.steps.find((step) => step.kind === "route");
    if (!route || !route.routeBranches?.length) throw new Error("WORKFLOW_ROUTE_INVALID");
    const ids = new Set(definition.steps.map((step) => step.id));
    if (route.routeBranches.some((branch) => !ids.has(branch.stepId))) throw new Error("WORKFLOW_ROUTE_TARGET_INVALID");
  }
  if (definition.mode === "evaluator-optimiser") {
    const evaluator = definition.steps.find((step) => step.kind === "evaluate");
    if (!evaluator || !definition.steps.some((step) => step.kind !== "evaluate")) throw new Error("WORKFLOW_EVALUATOR_INVALID");
    if (evaluator.improvementStepId && !idsFor(definition).has(evaluator.improvementStepId)) throw new Error("WORKFLOW_IMPROVEMENT_TARGET_INVALID");
  }
}

function idsFor(definition: WorkflowDefinition): Set<string> {
  return new Set(definition.steps.map((step) => step.id));
}

function selectRoute(step: import("../../core/workflow-contracts").WorkflowStepDefinition, input: Record<string, unknown>): string | undefined {
  const value = String(input[step.inputKey ?? "route"] ?? "");
  return step.routeBranches?.find((branch) => branch.when === value)?.stepId ?? step.defaultBranchStepId;
}

function estimateTokens(text: string): number { return Math.max(1, Math.ceil([...text].length / 3)); }


async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, cancel: () => Promise<unknown>): Promise<T> {
  if (signal.aborted) { await cancel(); throw new Error("工作流已取消。"); }
  return new Promise<T>((resolve, reject) => {
    const abort = () => { void cancel().then(() => reject(new Error("工作流已取消。")), reject); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", abort); resolve(value); }, (error) => { signal.removeEventListener("abort", abort); reject(error); });
  });
}
