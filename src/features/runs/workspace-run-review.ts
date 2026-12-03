import type { FrozenRunContext } from "../../core/composition-contracts";
import type {
  ActivityRecord,
  RuntimeEventType,
  RuntimeTurnDiffSnapshot,
  SessionSnapshot,
} from "../../core/contracts";
import { newId } from "../../core/ids";
import type { ProjectInstructionSnapshot } from "../../core/instruction-contracts";
import { cloneOptionalJson } from "../../core/json-snapshot";
import type { FrozenProviderSnapshot, ReviewPolicy } from "../../core/programming-contracts";
import type { ProviderHistoryEntry, ProviderRequest } from "../../core/provider-contracts";
import { errorMessage } from "../../core/runtime-error-contracts";
import type { TokenUsage } from "../../core/telemetry-contracts";
import type { ProjectInstructionLoader } from "../instructions/project-instruction-service";
import type { ProjectChangeResult, ProjectFilesystem } from "../programming/contracts";
import { changePresentation } from "../programming/project-tools";
import type { ModelProvider } from "../providers/model-provider";
import type { ReviewService } from "../review/review-service";
import type { ToolResourceCoordinator } from "../tools/resource-lock";
import type { WorkspaceService } from "../workspaces/workspace-service";

export function isProjectScopedTool(name: string): boolean {
  return name.startsWith("project.")
    || name.startsWith("terminal.")
    || name.startsWith("git.")
    || name.startsWith("workspace.")
    || name.startsWith("review.");
}

function addOptional(left: number | null, right: number | null): number | null {
  return left === null || right === null ? null : left + right;
}

export function addProviderUsage(current: TokenUsage | undefined, next: TokenUsage): TokenUsage {
  if (!current) return cloneOptionalJson(next);
  return {
    input: current.input + next.input,
    cacheHitInput: addOptional(current.cacheHitInput, next.cacheHitInput),
    cacheMissInput: addOptional(current.cacheMissInput, next.cacheMissInput),
    cacheWriteInput: addOptional(current.cacheWriteInput, next.cacheWriteInput),
    output: current.output + next.output,
    reasoning: current.reasoning + next.reasoning,
    toolUse: current.toolUse + next.toolUse,
    total: current.total + next.total,
    ...(current.promptMs != null || next.promptMs != null ? { promptMs: (current.promptMs ?? 0) + (next.promptMs ?? 0) } : {}),
    ...(current.outputMs != null || next.outputMs != null ? { outputMs: (current.outputMs ?? 0) + (next.outputMs ?? 0) } : {}),
    source: "provider",
  };
}

export function turnDiffFromToolPayload(payload: unknown): RuntimeTurnDiffSnapshot | undefined {
  const presentation = (payload as { presentation?: Record<string, unknown> })?.presentation;
  const kind = typeof presentation?.kind === "string" ? presentation.kind : "";
  if (!["project-change", "project-diff", "project-restore"].includes(kind)) return undefined;
  const paths = Array.isArray(presentation?.paths)
    ? presentation.paths.filter((path): path is string => typeof path === "string")
    : [];
  const patch = typeof presentation?.patch === "string" ? presentation.patch : undefined;
  const stats = patch ? patchStatsByPath(patch) : new Map<string, { additions: number; deletions: number }>();
  const fallback = patch ? countPatchLines(patch) : { additions: 0, deletions: 0 };
  const files = paths.map((path) => ({
    path,
    ...(stats.get(path.replaceAll("\\", "/")) ?? (paths.length === 1 ? fallback : { additions: 0, deletions: 0 })),
  }));
  return {
    summary: typeof presentation?.summary === "string" ? presentation.summary : `${files.length} 个文件已更新`,
    files,
    ...(patch ? { patch } : {}),
    ...(presentation?.patchTruncated === true ? { truncated: true } : {}),
    ...(typeof presentation?.artifactId === "string" ? { artifactId: presentation.artifactId } : {}),
  };
}

function patchStatsByPath(patch: string): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  let current: string | undefined;
  for (const line of patch.split(/\r?\n/u)) {
    if (line.startsWith("+++ ")) {
      current = line.slice(4).replace(/^b\//u, "").trim();
      if (current !== "/dev/null" && !stats.has(current)) stats.set(current, { additions: 0, deletions: 0 });
      continue;
    }
    if (!current || current === "/dev/null") continue;
    const entry = stats.get(current)!;
    if (line.startsWith("+") && !line.startsWith("+++")) entry.additions += 1;
    if (line.startsWith("-") && !line.startsWith("---")) entry.deletions += 1;
  }
  return stats;
}

function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split(/\r?\n/u)) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

export function workspaceFacts(session: SessionSnapshot, runId: string): {
  changed: boolean;
  checksPassed: boolean;
  ownedPaths: string[];
  evidence: Array<{ kind: string; summary: string; relativePaths?: string[] }>;
} {
  const owned = new Set<string>();
  const evidence: Array<{ kind: string; summary: string; relativePaths?: string[] }> = [];
  let changed = false;
  let checksPassed = false;
  for (const event of session.events) {
    if (!["tool.completed", "tool.failed", "tool.cancelled"].includes(event.type)) continue;
    const payload = event.payload as { runId?: string; presentation?: Record<string, unknown>; result?: string };
    if (payload.runId && payload.runId !== runId) continue;
    const presentation = payload.presentation;
    if (!presentation) continue;
    const paths = Array.isArray(presentation.paths)
      ? presentation.paths.filter((path): path is string => typeof path === "string")
      : [];
    const kind = typeof presentation.kind === "string" ? presentation.kind : "tool";
    const action = typeof presentation.action === "string" ? presentation.action : "";
    if (kind === "project-change" && event.type === "tool.completed" && !["diff", "restore"].includes(action)) {
      changed = true;
      for (const path of paths) owned.add(path.replaceAll("\\", "/"));
    }
    if (kind === "terminal-run" && event.type === "tool.completed") {
      const status = presentation.status;
      const purpose = presentation.purpose;
      if (status === "completed" && ["test", "build", "lint", "typecheck"].includes(String(purpose))) checksPassed = true;
    }
    evidence.push({
      kind,
      summary: typeof payload.result === "string" ? payload.result.slice(0, 1000) : kind,
      ...(paths.length ? { relativePaths: paths } : {}),
    });
  }
  return { changed, checksPassed, ownedPaths: [...owned], evidence: evidence.slice(-32) };
}

export async function loadSessionProjectInstructions(input: {
  session: SessionSnapshot;
  workingDirectory?: string;
  instructionLoader?: ProjectInstructionLoader;
  now: () => number;
  record: (session: SessionSnapshot, type: RuntimeEventType, payload: unknown) => Promise<void>;
}): Promise<ProjectInstructionSnapshot> {
  const { session, instructionLoader, now, record } = input;
  const workingDirectory = input.workingDirectory ?? session.workingDirectory;
  const snapshot = session.projectAccess?.enabled === true
    ? instructionLoader
      ? await instructionLoader.loadForRun(workingDirectory)
      : {
          status: {
            status: "missing" as const,
            canonicalPath: "AGENTS.md",
            revision: "missing",
            bytes: 0,
            message: "AGENTS.md 未设置。",
            loadedAt: now(),
          },
        }
    : {
        status: {
          status: "missing" as const,
          canonicalPath: "AGENTS.md",
          revision: "missing",
          bytes: 0,
          message: "未打开项目；AGENTS.md 未设置且未读取。",
          loadedAt: now(),
        },
      };
  const changed = Boolean(
    session.projectInstructions
    && session.projectInstructions.revision !== snapshot.status.revision,
  );
  const cachePlan = changed
    ? { ...session.cachePlan, profileGeneration: session.cachePlan.profileGeneration + 1 }
    : session.cachePlan;
  await record(session, "session.updated", {
    projectInstructions: snapshot.status,
    ...(changed ? { cachePlan } : {}),
  });
  return snapshot;
}

export async function restoreSessionProjectChange(input: {
  session: SessionSnapshot | undefined;
  sessionId: string;
  receiptId: string;
  hasSessionRuns: boolean;
  projectFilesystem?: ProjectFilesystem;
  resourceCoordinator: ToolResourceCoordinator;
  now: () => number;
  record: (session: SessionSnapshot, type: RuntimeEventType, payload: unknown) => Promise<void>;
}): Promise<ProjectChangeResult> {
  const { session, sessionId, receiptId, hasSessionRuns, projectFilesystem, resourceCoordinator, now, record } = input;
  if (!session?.projectAccess?.enabled || hasSessionRuns || !projectFilesystem) {
    return {
      ok: false,
      action: "restore",
      paths: [],
      beforeBytes: 0,
      afterBytes: 0,
      source: "live",
      error: {
        code: "RECOVERY_NOT_FOUND",
        message: "当前会话未打开项目、正在运行，或恢复服务不可用。",
        sentToModel: false,
      },
    };
  }
  const activityId = newId("restore-activity");
  const callId = newId("restore-call");
  const requested: ActivityRecord = {
    id: activityId,
    kind: "tool",
    title: "恢复项目删除",
    detail: `恢复回执 ${receiptId}`,
    status: "running",
    readOnly: false,
    callId,
    toolName: "project.restore-user-action",
    createdAt: now(),
  };
  await record(session, "tool.requested", requested);
  const controller = new AbortController();
  const lease = await resourceCoordinator.acquire(
    [{ key: session.workingDirectory, access: "write" }],
    controller.signal,
  );
  try {
    const result = await projectFilesystem.restore(
      session.workingDirectory,
      { receiptId },
      { sessionId, runId: newId("restore-run") },
      controller.signal,
    );
    const display = result.ok
      ? `已从回执 ${receiptId} 恢复 ${result.paths[0]}。`
      : result.error?.message ?? "恢复未完成。";
    if (result.ok) {
      await record(session, "tool.completed", {
        activityId,
        result: display,
        presentation: changePresentation(result, display),
      });
    } else {
      await record(session, "tool.failed", { activityId, result: display });
    }
    return cloneOptionalJson(result);
  } finally {
    lease.release();
  }
}

export async function finishWorkspaceRun(input: {
  session: SessionSnapshot;
  runId: string;
  workspaceId: string;
  reviewPolicy: ReviewPolicy;
  provider: ModelProvider;
  request: ProviderRequest;
  signal: AbortSignal;
  frozenContext?: FrozenRunContext;
  workspaceService?: WorkspaceService;
  reviewService?: ReviewService;
  record: (session: SessionSnapshot, type: RuntimeEventType, payload: unknown) => Promise<void>;
  recordRun: (session: SessionSnapshot, type: RuntimeEventType, payload: unknown, runId: string) => Promise<void>;
}): Promise<void> {
  const {
    session,
    runId,
    workspaceId,
    reviewPolicy,
    provider,
    request,
    signal,
    frozenContext,
    workspaceService,
    reviewService,
    record,
    recordRun,
  } = input;
  if (!workspaceService) return;
  const facts = workspaceFacts(session, runId);
  if (facts.ownedPaths.length) await workspaceService.recordOwnedPaths(workspaceId, facts.ownedPaths);
  await workspaceService.markCheckResult(workspaceId, facts.checksPassed, facts.changed ? "本 run 已记录项目变更。" : undefined);
  await recordRun(session, "workspace.updated", {
    workspaceId,
    runId,
    changed: facts.changed,
    checksPassed: facts.checksPassed,
    ownedPaths: facts.ownedPaths,
  }, runId);

  if (!reviewService?.shouldRun(reviewPolicy, { changed: facts.changed })) return;
  await recordRun(session, "review.started", { workspaceId, runId, policy: reviewPolicy, round: 1 }, runId);
  await recordRun(session, "run.checkpoint", { runId, phase: "review", status: "started" }, runId);
  try {
    const reviewContext = frozenContext ?? request.frozenRunContext;
    const reviewProviderSnapshot = reviewContext?.provider ?? {
      providerId: request.profileId,
      profileId: request.profileId,
      modelId: request.selectedModel,
      permissionMode: request.permissionMode,
      tools: request.tools,
      cachePlan: request.cachePlan,
      contextProfile: request.contextProfile,
    } satisfies FrozenProviderSnapshot;
    const frozenReviewTools = reviewContext?.toolDescriptors ?? request.tools;
    const result = await reviewService.run({
      policy: reviewPolicy,
      changed: facts.changed,
      round: 1,
      frozenProvider: cloneOptionalJson(reviewProviderSnapshot),
      evidence: facts.evidence,
      execute: async ({ allowedToolNames, evidence }) => {
        const reviewTools = frozenReviewTools.filter((tool) => allowedToolNames.some((name) => name === tool.name && tool.readOnly));
        const reviewHistory: ProviderHistoryEntry[] = [{
          id: newId("review-user"),
          role: "user",
          items: [{ type: "text", text: `只读审查本 run 的受管证据：${JSON.stringify(evidence)}。第一行只输出 PASS、ISSUES 或 UNPROVEN。` }],
        }];
        let text = "";
        let usage: TokenUsage | undefined;
        for await (const event of provider.stream({
          ...request,
          profileId: reviewProviderSnapshot.profileId,
          selectedModel: reviewProviderSnapshot.modelId,
          permissionMode: reviewProviderSnapshot.permissionMode ?? request.permissionMode,
          history: reviewHistory,
          tools: reviewTools,
          frozenRunContext: reviewContext,
        }, signal)) {
          if (event.kind === "text.delta") text += event.text;
          if (event.kind === "usage.completed") usage = addProviderUsage(usage, event.usage);
        }
        return {
          text,
          ...(usage ? { usage: { input: usage.input, output: usage.output, total: usage.total } } : {}),
          cache: usage ? { hit: usage.cacheHitInput, miss: usage.cacheMissInput } : undefined,
        };
      },
    });
    await workspaceService.markReviewResult(workspaceId, result.outcome);
    await recordRun(session, "review.completed", { workspaceId, runId, result }, runId);
    await recordRun(session, "run.checkpoint", { runId, phase: "review", status: "succeeded" }, runId);
    if (workspaceService.canAutoCommit(workspaceId)) {
      const committed = await workspaceService.commitIsolated(workspaceId, `完成 ${session.title} 的受管任务`, facts.ownedPaths);
      await record(session, "workspace.updated", { workspaceId, autoCommit: committed });
    }
  } catch (error) {
    await recordRun(session, "review.failed", {
      workspaceId,
      runId,
      detail: errorMessage(error),
    }, runId);
    await recordRun(session, "run.checkpoint", { runId, phase: "review", status: "failed" }, runId);
  }
}
