import { projectRootKey, sameProjectRoot } from "../../core/project-root";
import { SerialOperations } from "../../core/serial-operations";
import { cloneJson } from "../../core/json-snapshot";
import { PermissionMode, ToolRequest } from "../../core/contracts";
import { newId } from "../../core/ids";
import { PermissionAccessPersistence } from "../../core/ports";
import { posix, win32 } from "node:path";
import {
  ApprovalHostMode,
  FullAccessLevel,
  PermissionAccessGrantSnapshot,
  PermissionAccessSelection,
  PermissionSnapshot,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolApprovalResolutionRecord,
  ToolAuthorization,
  ToolAuthorizationInput,
  ToolAuthorizationResolution,
} from "../../core/permission-contracts";
import { sessionAgentEngine } from "../../core/agent-engine-contracts";
import { engineScopeOf, engineScopedId } from "../../core/engine-identity";

export type PermissionDecision =
  | { allowed: true; reason: "auto-read-only" | "auto-approved" | "review-read-only" | "review-project-approved" | "full-access" | "project-full-access" | "computer-full-access" }
  | { allowed: false; reason: "approval-required" | "review-risk-rejected" | "plan-read-only"; message?: string };

interface EffectiveAccess {
  level: FullAccessLevel;
  projectRoot?: string;
}

export function decideToolPermission(
  permissionMode: PermissionMode,
  tool: ToolRequest,
  _access?: EffectiveAccess,
  _projectRoot?: string,
): PermissionDecision {
  if (permissionMode === "full") return { allowed: true, reason: "full-access" };
  if (permissionMode === "review") {
    if (tool.readOnly) return { allowed: true, reason: "review-read-only" };
    if (_access?.level === "project-full" && tool.scope === "project" && isReviewProjectActionAllowed(tool, _projectRoot)) {
      return { allowed: true, reason: "review-project-approved" };
    }
    return { allowed: false, reason: "review-risk-rejected", message: "规划自动审核拒绝了越界或高风险动作；未请求人工批准。" };
  }
  if (permissionMode === "auto") {
    if (tool.readOnly) return { allowed: true, reason: "auto-read-only" };
    if (_access?.level === "project-full" && tool.scope === "project") return { allowed: true, reason: "project-full-access" };
    if (_access?.level === "computer-full") return { allowed: true, reason: "computer-full-access" };
    // Accept-edits semantics: project mutations may proceed automatically,
    // while computer/file writes and terminal commands still require a
    // one-shot approval. External coordination remains non-local and keeps its
    // historic auto approval behavior.
    if (tool.name.startsWith("file.") || tool.name.startsWith("terminal.")) {
      return { allowed: false, reason: "approval-required" };
    }
    return { allowed: true, reason: "auto-approved" };
  }
  return { allowed: false, reason: "approval-required" };
}

/**
 * Review mode is intentionally input-sensitive for terminal.run. Project
 * scope alone is not an execution authorization: only a small, auditable set
 * of single-command diagnostics and project lifecycle checks may auto-run.
 * Everything unknown, chained, traversing, or outside the selected project
 * fails closed before a process is started.
 */
function isReviewProjectActionAllowed(tool: ToolRequest, projectRoot?: string): boolean {
  if (tool.name !== "terminal.run") return true;
  if (!projectRoot) return false;
  const command = typeof tool.input?.command === "string" ? tool.input.command.trim() : "";
  if (!command || /[\r\n;|&<>`]/u.test(command) || /\$[({]/u.test(command) || /(^|[\s'"`])\.\.([\\/]|$)/u.test(command)) return false;
  const cwd = typeof tool.input?.cwd === "string" ? tool.input.cwd.trim() : "";
  if (cwd && !isProjectContainedPath(cwd, projectRoot)) return false;
  if (absoluteWindowsPaths(command).some((path) => !isProjectContainedPath(path, projectRoot))) return false;
  if (projectRoot.startsWith("/") && [...command.matchAll(/(?:^|[\s'"=])(\/[^\s'"`;|&<>]*)/gu)]
    .some((match) => !isProjectContainedPath(match[1], projectRoot))) return false;

  if (/^Write-Output(?:\s|$)/iu.test(command)) return true;
  if (projectRoot.startsWith("/") && /^(?:printf|pwd)(?:\s|$)/u.test(command)) return true;
  if (/^\[Console\]::Out\.Write(?:Line)?\([^\r\n]*\)$/iu.test(command)) return true;
  if (/^(?:Get-ChildItem|Get-Content|Test-Path|Select-String)(?:\s|$)/iu.test(command)) return true;
  if (/^git\s+(?:status|diff|log)(?:\s|$)/iu.test(command)) return true;

  const purpose = typeof tool.input?.purpose === "string" ? tool.input.purpose : "command";
  if (!["build", "test", "lint", "typecheck"].includes(purpose)) return false;
  return /^(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:(?:run\s+)?(?:build|test|lint|typecheck|check))(?:\s|$)/iu.test(command);
}

function absoluteWindowsPaths(command: string): string[] {
  return command.match(/(?:[A-Za-z]:[\\/]|\\\\)[^\s'"`;|&<>]*/gu) ?? [];
}

function isProjectContainedPath(candidate: string, projectRoot: string): boolean {
  const paths = projectRoot.startsWith("/") ? posix : win32;
  const normalizedRoot = paths.resolve(projectRoot);
  const normalizedCandidate = paths.isAbsolute(candidate)
    ? paths.resolve(candidate)
    : paths.resolve(normalizedRoot, candidate);
  const relative = paths.relative(normalizedRoot, normalizedCandidate);
  return relative === "" || (!relative.startsWith("..") && !paths.isAbsolute(relative));
}

interface PendingAuthorization {
  grantKey: string;
  request: ToolApprovalRequest;
  resolution: Promise<ToolAuthorizationResolution>;
  resolve: (resolution: ToolAuthorizationResolution) => void;
  removeAbortListener: () => void;
}

export interface RememberedAccessStore {
  load(): Promise<string[] | undefined>;
  save(grants: string[]): Promise<void>;
}

export function toolAuthorizationKey(tool: Pick<ToolRequest, "name" | "scope" | "readOnly" | "authorizationIdentity">): string {
  return JSON.stringify([tool.name, tool.scope, tool.readOnly, tool.authorizationIdentity ?? "built-in"]);
}

interface PendingRunGrant {
  sessionId: string;
  level: FullAccessLevel;
  projectRoot?: string;
}

interface ActiveRunGrant extends PendingRunGrant {
  runId: string;
}

export class PermissionPolicy {
  private readonly rememberedTools = new Set<string>();
  private rememberedInitialized = false;
  private readonly accessWrites = new SerialOperations();
  private unsavedRevocation = false;
  private readonly grantWrites = new SerialOperations();
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly resolved: ToolApprovalResolutionRecord[] = [];
  private readonly pendingRunGrants = new Map<string, PendingRunGrant>();
  private readonly activeRunGrants = new Map<string, ActiveRunGrant | null>();
  private readonly runtimeSessionGrants = new Map<string, PendingRunGrant>();
  private trustedProjectRoots = new Map<string, string>();
  private initialization?: Promise<void>;

  constructor(
    private readonly approvalHostMode: ApprovalHostMode = "interactive",
    private readonly now: () => number = Date.now,
    private readonly persistence?: PermissionAccessPersistence,
    private readonly rememberedAccess?: RememberedAccessStore,
  ) {}

  initialize(): Promise<void> {
    this.initialization ??= this.loadGrants().catch(error => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  private async loadGrants(): Promise<void> {
    const roots = await this.persistence?.loadTrustedProjectRoots() ?? [];
    const grants = await this.rememberedAccess?.load();
    for (const root of roots) {
      if (root.trim()) this.trustedProjectRoots.set(projectRootKey(root), root);
    }
    this.rememberedInitialized = grants !== undefined;
    for (const grant of grants ?? []) this.rememberedTools.add(grant);
  }

  /** One migration for capabilities explicitly authorized by this desktop user.
   * Later tools and wider scopes must obtain their own remembered grant. */
  async authorizeInitialTools(tools: Array<Pick<ToolRequest, "name" | "scope" | "readOnly" | "authorizationIdentity">>): Promise<void> {
    const store = this.rememberedAccess;
    if (!store) return;
    const keys = tools.map(toolAuthorizationKey);
    await this.grantWrites.run(async () => {
      await this.initialize();
      if (this.rememberedInitialized) return;
      await store.save(keys);
      keys.forEach(key => this.rememberedTools.add(key));
      this.rememberedInitialized = true;
    });
  }

  async setAccess(
    sessionId: string,
    projectRoot: string | undefined,
    selection: PermissionAccessSelection,
  ): Promise<boolean> {
    if ((selection === "project-trusted" || selection === "project-run") && !projectRoot) return false;
    return this.accessWrites.run(async () => {
      this.pendingRunGrants.delete(sessionId);
      this.runtimeSessionGrants.delete(sessionId);
      const key = projectRootKey(projectRoot ?? "");
      const trust = selection === "project-trusted" ? projectRoot : undefined;
      // A failed durable removal must not give the withdrawn grant to a new run in this process.
      if (!trust && key && this.trustedProjectRoots.delete(key)) this.unsavedRevocation = true;
      if (this.unsavedRevocation || (trust && this.trustedProjectRoots.get(key) !== trust)) {
        const next = new Map(this.trustedProjectRoots);
        if (trust) next.set(key, trust);
        await this.persistence?.saveTrustedProjectRoots([...next.values()].sort((a, b) => a.localeCompare(b, "en")));
        this.trustedProjectRoots = next;
        this.unsavedRevocation = false;
      }

      if (selection === "project-run") {
        this.pendingRunGrants.set(sessionId, { sessionId, level: "project-full", projectRoot: key });
      } else if (selection === "computer-run") {
        this.pendingRunGrants.set(sessionId, { sessionId, level: "computer-full" });
      } else if (selection === "computer-runtime") {
        this.runtimeSessionGrants.set(sessionId, { sessionId, level: "computer-full" });
      }
      return true;
    });
  }

  freezeRun(sessionId: string, runId: string, projectRoot?: string): void {
    if (this.activeRunGrants.has(runId)) return;
    // Absence at start is a frozen choice too. Later project settings apply to later runs.
    this.activeRunGrants.set(runId, null);
    const pending = this.pendingRunGrants.get(sessionId);
    if (pending) {
      this.pendingRunGrants.delete(sessionId);
      if (pending.level === "project-full" && !sameProjectRoot(pending.projectRoot, projectRoot)) return;
      this.activeRunGrants.set(runId, { ...pending, runId });
      return;
    }
    const runtime = this.runtimeSessionGrants.get(sessionId);
    if (runtime) {
      this.activeRunGrants.set(runId, { ...runtime, runId });
      return;
    }
    if (projectRoot && this.trustedProjectRoots.has(projectRootKey(projectRoot))) {
      this.activeRunGrants.set(runId, {
        sessionId,
        runId,
        level: "project-full",
        projectRoot: projectRootKey(projectRoot),
      });
    }
  }

  begin(input: ToolAuthorizationInput): ToolAuthorization {
    if (input.signal.aborted) {
      return {
        state: "rejected",
        resolution: Promise.resolve({ allowed: false, reason: "cancelled", message: "运行已取消，工具未执行。" }),
      };
    }
    if (input.permissionMode === "plan" && !input.tool.readOnly) {
      return {
        state: "rejected",
        resolution: Promise.resolve({
          allowed: false,
          reason: "plan-read-only",
          message: "计划模式只允许只读工具；本次副作用工具未执行。",
        }),
      };
    }
    const remembered = this.rememberedAccess && this.rememberedTools.has(toolAuthorizationKey(input.tool));
    if (remembered) return { state: "allowed", resolution: Promise.resolve({ allowed: true, reason: "remembered-access" }) };
    const decision = this.rememberedAccess ? { allowed: false as const, reason: "approval-required" as const } : decideToolPermission(
      input.permissionMode,
      input.tool,
      this.effectiveAccess(input.sessionId, input.runId, input.projectRoot),
      input.projectRoot,
    );
    if (decision.allowed) return { state: "allowed", resolution: Promise.resolve(decision) };
    if (decision.reason === "review-risk-rejected") {
      return {
        state: "rejected",
        resolution: Promise.resolve({ allowed: false, reason: decision.reason, message: decision.message ?? "规划自动审核拒绝了本次动作。" }),
      };
    }
    if (this.approvalHostMode === "fail-closed") {
      return {
        state: "rejected",
        resolution: Promise.resolve({
          allowed: false,
          reason: "host-fail-closed",
          message: "当前入口不支持交互批准，工具已安全拒绝；请在桌面端使用批准界面。",
        }),
      };
    }

    const engineId = sessionAgentEngine(input.engineId ?? engineScopeOf(input.runId) ?? engineScopeOf(input.sessionId));
    const key = approvalKey(engineId, input.sessionId, input.runId, input.tool.id);
    const existing = this.pending.get(key);
    if (existing) return { state: "pending", request: cloneJson(existing.request), resolution: existing.resolution };
    const rawApprovalId = newId("approval");
    const approvalId = engineScopedId(engineId, "approval", rawApprovalId);
    const startedAt = this.now();
    const request: ToolApprovalRequest = {
      id: approvalId,
      approvalId,
      engineId,
      sessionId: input.sessionId,
      runId: input.runId,
      callId: input.tool.id,
      targetItemId: engineScopeOf(input.tool.id)
        ? input.tool.id
        : engineScopedId(engineId, "item", input.tool.id),
      toolName: input.tool.name,
      summary: input.tool.summary,
      readOnly: input.tool.readOnly,
      permissionMode: input.permissionMode,
      status: "pending",
      createdAt: startedAt,
      startedAt,
    };
    let resolve!: (resolution: ToolAuthorizationResolution) => void;
    const resolution = new Promise<ToolAuthorizationResolution>((complete) => { resolve = complete; });
    const abort = () => this.finish(key, {
      allowed: false,
      reason: "cancelled",
      message: "运行已取消，待批准工具未执行。",
    });
    input.signal.addEventListener("abort", abort, { once: true });
    this.pending.set(key, {
      grantKey: toolAuthorizationKey(input.tool),
      request,
      resolution,
      resolve,
      removeAbortListener: () => input.signal.removeEventListener("abort", abort),
    });
    if (input.signal.aborted) abort();
    return { state: "pending", request: cloneJson(request), resolution };
  }

  resolve(sessionId: string, runId: string, callId: string, decision: ToolApprovalDecision): boolean {
    // Persistent approvals must finish their durable write before execution.
    if (decision === "allow-always") return false;
    const entry = [...this.pending.entries()].find(([, pending]) =>
      pending.request.sessionId === sessionId
      && pending.request.runId === runId
      && pending.request.callId === callId);
    if (!entry) return false;
    const [key] = entry;
    return this.finish(key, decision === "allow-once"
      ? { allowed: true, reason: "allow-once" }
      : { allowed: false, reason: "rejected", message: "用户已拒绝本次工具调用；工具未执行。" });
  }

  async resolveRemembered(sessionId: string, runId: string, callId: string, decision: ToolApprovalDecision): Promise<boolean> {
    if (decision !== "allow-always") return this.resolve(sessionId, runId, callId, decision);
    if (!this.rememberedAccess) return false;
    return this.grantWrites.run(async () => {
      const entry = [...this.pending.entries()].find(([, item]) => item.request.sessionId === sessionId && item.request.runId === runId && item.request.callId === callId);
      if (!entry) return false;
      const [key, pending] = entry;
      const grants = [...new Set([...this.rememberedTools, pending.grantKey])];
      await this.rememberedAccess!.save(grants);
      this.rememberedTools.add(pending.grantKey);
      this.rememberedInitialized = true;
      return this.finish(key, { allowed: true, reason: "remembered-access" });
    });
  }

  snapshot(): PermissionSnapshot {
    return {
      approvalHostMode: this.approvalHostMode,
      pending: [...this.pending.values()]
        .map((entry) => cloneJson(entry.request))
        .sort((left, right) => left.createdAt - right.createdAt),
      resolved: this.resolved.map((record) => cloneJson(record)),
      access: {
        pendingRuns: [...this.pendingRunGrants.values()].map((grant) => snapshotGrant(grant, "run")),
        activeRuns: [...this.activeRunGrants.values()].filter(grant => grant !== null).map(grant => snapshotGrant(grant, "run")),
        runtimeSessions: [...this.runtimeSessionGrants.values()].map((grant) => snapshotGrant(grant, "runtime")),
        trustedProjects: [...this.trustedProjectRoots.values()].sort((left, right) => left.localeCompare(right, "en")),
      },
    };
  }

  cancelRun(runId: string): void {
    this.activeRunGrants.delete(runId);
    for (const [key, pending] of this.pending.entries()) {
      if (pending.request.runId !== runId) continue;
      this.finish(key, {
        allowed: false,
        reason: "cancelled",
        message: "运行已结束，待批准工具未执行。",
      });
    }
  }

  private effectiveAccess(sessionId: string, runId: string, projectRoot?: string): EffectiveAccess | undefined {
    const run = this.activeRunGrants.get(runId);
    if (run !== undefined) return run?.sessionId === sessionId ? run : undefined;
    const runtime = this.runtimeSessionGrants.get(sessionId);
    if (runtime) return { level: runtime.level, projectRoot: runtime.projectRoot };
    if (projectRoot && this.trustedProjectRoots.has(projectRootKey(projectRoot))) {
      return { level: "project-full", projectRoot: projectRootKey(projectRoot) };
    }
    return undefined;
  }

  private finish(key: string, resolution: ToolAuthorizationResolution): boolean {
    const pending = this.pending.get(key);
    if (!pending) return false;
    this.pending.delete(key);
    pending.removeAbortListener();
    this.resolved.push({
      approvalId: pending.request.approvalId,
      engineId: pending.request.engineId,
      sessionId: pending.request.sessionId,
      runId: pending.request.runId,
      targetItemId: pending.request.targetItemId,
      decision: resolution.allowed ? "allowed" : resolution.reason === "cancelled" ? "cancelled" : "rejected",
      reason: resolution.reason,
      startedAt: pending.request.startedAt,
      completedAt: this.now(),
    });
    if (this.resolved.length > 128) this.resolved.splice(0, this.resolved.length - 128);
    pending.resolve(resolution);
    return true;
  }
}

function approvalKey(engineId: string, sessionId: string, runId: string, callId: string): string {
  return `${engineId}:${sessionId}:${runId}:${callId}`;
}

function snapshotGrant(
  grant: PendingRunGrant | ActiveRunGrant,
  duration: "run" | "runtime",
): PermissionAccessGrantSnapshot {
  return {
    sessionId: grant.sessionId,
    ...("runId" in grant ? { runId: grant.runId } : {}),
    ...(grant.projectRoot ? { projectRoot: grant.projectRoot } : {}),
    level: grant.level,
    duration,
  };
}
