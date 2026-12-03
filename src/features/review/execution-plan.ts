import type { RuntimeEventType, RuntimePlanSnapshot } from "../../core/contracts";
import type { ProviderToolCallItem, ProviderToolResultItem } from "../../core/provider-contracts";
import { toolResultFingerprint } from "../tools/result-identity";
import { cloneJson } from "../../core/json-snapshot";

export interface ReviewExecutionPlan {
  id: string;
  checkpointId: string;
  steps: Array<{
    id: string;
    title: string;
    status: "pending" | "in_progress" | "completed" | "blocked";
  }>;
}

export function buildReviewExecutionPlan(runId: string): ReviewExecutionPlan {
  return {
    id: `review-plan-${runId}`,
    checkpointId: "inspect",
    steps: [
      { id: "inspect", title: "检查当前项目状态与必要上下文", status: "in_progress" },
      { id: "execute", title: "执行计划内且风险审核通过的项目动作", status: "pending" },
      { id: "verify", title: "核对产物、工具结果与完成条件", status: "pending" },
    ],
  };
}

export class ReviewNoProgressError extends Error {
  constructor(readonly checkpointId: string, readonly fingerprint: string) {
    super(`规划检查点 ${checkpointId} 出现等价只读动作且没有新产物或计划推进；已停止下一次 Provider 请求。`);
  }
}

/** Owns one review run's checkpoint transitions and repeated-read evidence.
 * The plan is supplied by the caller and remains the checkpoint DTO it can persist.
 */
export class ReviewProgress {
  private readonly reads = new Set<string>();
  stalled?: ReviewNoProgressError;

  constructor(
    private readonly plan: ReviewExecutionPlan,
    private readonly emit: (type: RuntimeEventType, payload: unknown) => Promise<void>,
  ) {}

  async publishCheckpoint(): Promise<void> {
    await this.emit("plan.updated", { plan: projectReviewPlan(this.plan) });
    await this.emit("run.checkpoint", { phase: "review", status: "started", reviewPlan: cloneJson(this.plan) });
  }

  clearReadHistory(): void {
    this.reads.clear();
    this.stalled = undefined;
  }

  async observeTool(call: ProviderToolCallItem, result: ProviderToolResultItem, readOnly: boolean, repeatedArithmetic: boolean): Promise<void> {
    if (readOnly) {
      const key = toolResultFingerprint(call, result);
      if (this.reads.has(key) && !repeatedArithmetic) this.stalled = new ReviewNoProgressError(this.plan.checkpointId, key);
      else this.reads.add(key);
    } else if (!result.isError) {
      this.clearReadHistory();
    }
    if (advanceReviewPlan(this.plan, readOnly, result.isError === true)) await this.publishCheckpoint();
  }

  async finish(): Promise<void> {
    completeReviewPlan(this.plan);
    await this.emit("plan.updated", { plan: projectReviewPlan(this.plan) });
  }
}

function advanceReviewPlan(plan: ReviewExecutionPlan, readOnly: boolean, failed: boolean): boolean {
  const current = plan.steps.find((step) => step.id === plan.checkpointId);
  if (!current) return false;
  if (failed) {
    current.status = "blocked";
    return true;
  }
  // These are execution phases, not a counter of successful tools. Several
  // edits still belong to execution; only a later read can begin verification.
  const inspect = plan.steps.find((step) => step.id === "inspect");
  const execute = plan.steps.find((step) => step.id === "execute");
  const verify = plan.steps.find((step) => step.id === "verify");
  if (!readOnly && inspect && execute && verify) {
    inspect.status = "completed";
    execute.status = "in_progress";
    verify.status = "pending";
    plan.checkpointId = execute.id;
    return true;
  }
  if (readOnly && current.id === execute?.id && current.status === "in_progress" && verify) {
    execute.status = "completed";
    verify.status = "in_progress";
    plan.checkpointId = verify.id;
    return true;
  }
  if (readOnly && current !== execute && current.status === "blocked") {
    current.status = "in_progress";
    return true;
  }
  return false;
}

function projectReviewPlan(plan: ReviewExecutionPlan): RuntimePlanSnapshot {
  return {
    explanation: "自动审核项目内动作；越界或高风险动作会被拒绝。进度依据工具结果更新，未核验的步骤保留待完成。",
    steps: plan.steps.map((step) => ({ id: step.id, step: step.title, status: step.status })),
  };
}

function completeReviewPlan(plan: ReviewExecutionPlan): void {
  const current = plan.steps.find((step) => step.id === plan.checkpointId);
  if (current?.status === "in_progress" && current.id !== "execute") current.status = "completed";
}
