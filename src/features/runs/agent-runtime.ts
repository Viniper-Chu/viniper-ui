import { sameProjectRoot } from "../../core/project-root";
import type { PreparedProviderRoute } from "../providers/model-provider";
import { planRunRecovery } from "./run-recovery";
import { RunTasks } from "./run-tasks";
import { SerialOperations } from "../../core/serial-operations";
import { REASONING_LEVELS } from "../../core/reasoning-levels";
import { buildReviewExecutionPlan } from "../review/execution-plan";
import { EventCommitError, RunEventJournal, type PendingRunEnd } from "./run-event-journal";
import { DEFAULT_PRODUCT_SETTINGS, isRunConcurrency, MAX_RUN_CONCURRENCY } from "../../core/cp7-contracts";
import { cloneOptionalJson } from "../../core/json-snapshot";
import {
  AgentIntent,
  AgentIterationLimit,
  AgentMessage,
  ActivityRecord,
  IntentOrigin,
  PermissionMode,
  PRODUCT_BADGE,
  PRODUCT_VERSION,
  RELEASE_STAGE,
  RunCompletion,
  ToolRequest,
  RuntimeEvent,
  RuntimeEventType,
  RuntimeSnapshot,
  SessionSnapshot,
  RunSnapshot,
  RunStatus,
} from "../../core/contracts";
import { FrozenProviderSnapshot, ReviewPolicy, WorkspaceMode } from "../../core/programming-contracts";
import { CoordinationWait } from "../../core/coordination-contracts";
import { LoadedSkill } from "../../core/extension-contracts";
import { ProjectInstructionSnapshot } from "../../core/instruction-contracts";
import {
  PermissionAccessSelection,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "../../core/permission-contracts";
import { newId } from "../../core/ids";
import type { RuntimeCommitReceipt, RuntimePersistence } from "../../core/ports";
import { ProviderHistoryEntry, ProviderRequest, ProviderToolCallItem, ProviderToolResultItem } from "../../core/provider-contracts";
import { AgentEngineId, DEFAULT_AGENT_ENGINE, sessionAgentEngine } from "../../core/agent-engine-contracts";
import { TokenUsage } from "../../core/telemetry-contracts";
import {
  buildCachePlan,
  buildContextProfile,
  stableContextSkills,
  stableContextTools,
} from "../cache/cache-plan";
import { ProviderRegistry } from "../providers/provider-registry";
import { enqueueIntent, takeNextIntent } from "../queue/intent-queue";
import { SessionCatalog } from "../sessions/session-catalog";
import { applyRuntimeReceipt, restoreSessionJournal } from "../sessions/session-reducer";
import { TokenLedger } from "../telemetry/token-ledger";
import { ProjectInstructionLoader } from "../instructions/project-instruction-service";
import { PermissionPolicy } from "../permissions/permission-policy";
import { DemoReadOnlyTool } from "../tools/demo-tool";
import { ToolRegistry } from "../tools/tool-registry";
import { ProjectChangeResult, ProjectFilesystem } from "../programming/contracts";
import { ToolResourceCoordinator } from "../tools/resource-lock";
import { dispatchToolCall } from "./tool-loop/agent-tool-loop";
import { ManagedArtifactService } from "../tool-output/managed-artifact-service";
import { projectProviderEvent } from "./provider-event-projector";
import { WorkspaceService } from "../workspaces/workspace-service";
import { ReviewService } from "../review/review-service";
import { GitService } from "../git/contracts";
import { REVIEW_READ_ONLY_TOOLS } from "../review/contracts";
import { MemoryService } from "../memory/memory-service";
import { ContextCompactionService } from "./context-compaction-service";
import { SmartRoutingService } from "../providers/model-routing-service";
import { RoutingDecision } from "../../core/routing-contracts";
import { SessionQuery, SessionQueryResult } from "../../core/session-query-contracts";
import { querySessions } from "../sessions/session-query";
import { ProviderTransportError } from "../providers/protocols/shared/provider-transport";
import type { ExtensionRunSnapshot } from "../extensions/extension-manager";
import { CompositionService } from "../composition/composition-service";
import { freezeRunContext } from "../composition/frozen-run-context";
import { LifecycleInterceptorService } from "../composition/lifecycle-interceptors";
import { RunSteeringService, SteeringReceipt } from "../composition/run-steering";
import { LifecyclePhase } from "../../core/lifecycle-contracts";
import type { CodeSubcallInput, CodeSubcallResult } from "../../core/code-mode-contracts";
import { recoverDanglingToolCalls } from "./provider-history-recovery";
import { CodeRuntimeService } from "../code-mode/code-runtime";
import { createRunCodeTool } from "../code-mode/run-code-tool";
import type { ToolExecutionContext } from "../tools/tool-registry";
import type { FrozenRunContext } from "../../core/composition-contracts";
import { engineScopedId, engineScopeOf } from "../../core/engine-identity";
import { errorMessage, runtimeErrorEnvelope, type RuntimeErrorEnvelope } from "../../core/runtime-error-contracts";
import { ClaudeCodeEngineAdapter, ViniperEngineAdapter } from "../agent-engines/engine-adapters";
import { documentHints, filterLocalModelTools, isInlineMathExercise, legacyDocumentHints, relevantFileTools, toolsForCurrentTurn } from "./current-turn-tools";
import {
  addProviderUsage,
  finishWorkspaceRun,
  isProjectScopedTool,
  loadSessionProjectInstructions,
  restoreSessionProjectChange,
  turnDiffFromToolPayload,
} from "./workspace-run-review";

export interface SendResult {
  runId?: string;
  accepted: boolean;
  queued: boolean;
  reason?: string;
}

export type RuntimeListener = (snapshot: RuntimeSnapshot) => void;
export type RunCompletionListener = (completion: RunCompletion) => void | Promise<void>;

interface RunControl {
  queueCommitPending?: boolean;
  preparedRoute?: PreparedProviderRoute;
  runId: string;
  controller: AbortController;
  origin: IntentOrigin;
  text: string;
  userText?: string;
  documentContext?: string;
  hostInstructions?: string;
  roomTranscript?: boolean;
  roomHistory?: string[];
  status: RunStatus;
  createdAt: number;
  recovery?: boolean;
  workspaceMode?: WorkspaceMode;
  reviewPolicy?: ReviewPolicy;
  commitRequested?: boolean;
  workspaceId?: string;
  providerSnapshot?: FrozenProviderSnapshot;
  routing?: RoutingDecision;
  routingRequest?: AgentIntent["routing"];
  providerAttempt?: import("../../core/provider-runtime-contracts").ProviderAttemptSnapshot;
  frozenContext?: FrozenRunContext;
  memoryEnabled?: boolean;
  planning?: boolean;
}

export interface RunSkillLoader {
  loadForRun(sessionId: string): Promise<LoadedSkill[]>;
}

export interface ProviderRequestLimits {
  review?: AgentIterationLimit;
  fullAccess?: AgentIterationLimit;
}

export function resolveProviderRequestLimit(
  permissionMode: PermissionMode,
  overrides?: ProviderRequestLimits,
): AgentIterationLimit {
  const configured = permissionMode === "review" ? overrides?.review : overrides?.fullAccess;
  if (configured === "unlimited") return configured;
  if (Number.isInteger(configured) && Number(configured) > 0) return Number(configured);
  return permissionMode === "review" ? 6 : 10;
}

type ObserverChannel = "event" | "snapshot" | "change";

export interface AgentRuntimeOptions {
  reportObserverFailure?: (channel: ObserverChannel) => void;
  persistence: RuntimePersistence;
  defaultWorkingDirectory: string;
  defaultProjectAccess?: SessionSnapshot["projectAccess"];
  tokenLedger: TokenLedger;
  skillLoader?: RunSkillLoader;
  instructionLoader?: ProjectInstructionLoader;
  permissionPolicy?: PermissionPolicy;
  registry: ProviderRegistry;
  toolRegistry: ToolRegistry;
  projectFilesystem?: ProjectFilesystem;
  workspaceService?: WorkspaceService;
  gitService?: GitService;
  reviewService?: ReviewService;
  memoryService?: MemoryService;
  compactionService?: ContextCompactionService;
  routingService?: SmartRoutingService;
  artifactService?: ManagedArtifactService;
  extensionSnapshotProvider?: () => ExtensionRunSnapshot;
  now?: () => number;
  maxConcurrentRuns?: number;
  maxPendingRuns?: number;
  maxSessionQueue?: number;
  /** Host-owned bounded acceptance override. Production defaults remain review=6/fullAccess=10. */
  providerRequestLimits?: ProviderRequestLimits;
  /** Crash recovery policy for unfinished runs found during startup. Defaults to "replay". */
  interruptedRunPolicy?: "replay" | "fail";
  modelAvailability?: (providerId: string, modelId: string) => boolean;
  composition?: CompositionService;
  lifecycle?: LifecycleInterceptorService;
  steering?: RunSteeringService;
  codeRuntime?: CodeRuntimeService;
  viniperEngineAdapter?: ViniperEngineAdapter;
  claudeCodeEngineAdapter?: ClaudeCodeEngineAdapter;
}

export class AgentRuntime {
  private catalog = new SessionCatalog();
  private readonly listeners = new Set<RuntimeListener>();
  private readonly warnedObservers = new WeakSet<object>();
  private readonly completionListeners = new Set<RunCompletionListener>();
  private readonly runs = new Map<string, RunControl>();
  private readonly deletingSessions = new Map<string, string>();
  private readonly sessionRuns = new Map<string, Set<string>>();
  private readonly runSnapshots = new Map<string, RunSnapshot>();
  private readonly pendingRuns: RunControl[] = [];
  private maxConcurrentRuns: number;
  private readonly maxPendingRuns: number;
  private readonly maxSessionQueue: number;
  private readonly registry: ProviderRegistry;
  private readonly routingService: SmartRoutingService;
  private readonly toolRegistry: ToolRegistry;
  private readonly now: () => number;
  private readonly permissionPolicy: PermissionPolicy;
  private readonly resourceCoordinator = new ToolResourceCoordinator();
  private readonly persistenceWrites = new SerialOperations();
  private readonly eventListeners = new Set<(event: RuntimeEvent) => void>();
  private readonly changeListeners = new Set<() => void>();
  private readonly runTasks = new RunTasks();
  private readonly pendingEnds = new Map<string, PendingRunEnd>();
  private readonly journal: RunEventJournal;
  private readonly turnUsageProjection = new Map<string, { signature: string; projectedAt: number }>();
  private readonly composition: CompositionService;
  private readonly lifecycle: LifecycleInterceptorService;
  private readonly steering: RunSteeringService;
  private readonly codeRuntime: CodeRuntimeService;
  private readonly viniperEngineAdapter: ViniperEngineAdapter;
  private readonly claudeCodeEngineAdapter?: ClaudeCodeEngineAdapter;

  constructor(private readonly options: AgentRuntimeOptions) {
    this.registry = options.registry;
    this.toolRegistry = options.toolRegistry;
    this.now = options.now ?? Date.now;
    this.journal = new RunEventJournal(options.persistence, () => this.catalog, this.now);
    this.routingService = options.routingService ?? new SmartRoutingService(this.registry, this.now);
    this.permissionPolicy = options.permissionPolicy ?? new PermissionPolicy("interactive", options.now ?? Date.now);
    this.composition = options.composition ?? new CompositionService();
    this.lifecycle = options.lifecycle ?? new LifecycleInterceptorService();
    this.steering = options.steering ?? new RunSteeringService(this.now);
    this.codeRuntime = options.codeRuntime ?? new CodeRuntimeService();
    this.viniperEngineAdapter = options.viniperEngineAdapter ?? new ViniperEngineAdapter();
    this.claudeCodeEngineAdapter = options.claudeCodeEngineAdapter;
    if (!this.toolRegistry.has("demo.read-only-preview")) this.toolRegistry.register(new DemoReadOnlyTool());
    if (!this.toolRegistry.has("run_code")) this.toolRegistry.register(createRunCodeTool(this.codeRuntime));
    this.maxConcurrentRuns = Math.min(MAX_RUN_CONCURRENCY, Math.max(1, Math.floor(options.maxConcurrentRuns ?? DEFAULT_PRODUCT_SETTINGS.maxConcurrentRuns)));
    this.maxPendingRuns = Math.min(512, Math.max(1, Math.floor(options.maxPendingRuns ?? 128)));
    this.maxSessionQueue = Math.min(256, Math.max(1, Math.floor(options.maxSessionQueue ?? 64)));
  }

  async initialize(): Promise<void> {
    const resume = await this.restoreSessions();
    await resume();
  }

  // The desktop installs its tools and observers against the restored catalog before admitting replays.
  async restoreSessions(): Promise<() => Promise<void>> {
    await this.permissionPolicy.initialize();
    const saved = await this.options.persistence.load();
    if (saved && saved.application.sessions.length > 0) {
      const eventsBySession = new Map<string, RuntimeEvent[]>();
      for (const event of saved.events) {
        const events = eventsBySession.get(event.sessionId) ?? [];
        events.push(event);
        eventsBySession.set(event.sessionId, events);
      }
      let recoveredHistory = false;
      const normalizedSessions = saved.application.sessions.map((session) => {
        const recovery = recoverDanglingToolCalls(session.providerHistory);
        if (recovery.changed) recoveredHistory = true;
        return recovery.changed ? { ...session, providerHistory: recovery.history } : session;
      });
      const recoveryCandidates: Array<{ sessionId: string; runId: string; text: string; origin: IntentOrigin; createdAt: number }> = [];
      const interrupted: Array<{event: RuntimeEvent; run: RunSnapshot}> = [];
      const sessions: SessionSnapshot[] = normalizedSessions.map(session => {
        const restored = restoreSessionJournal(session, eventsBySession.get(session.id) ?? []);
        const recovery = planRunRecovery(restored, this.options.interruptedRunPolicy, this.now);
        for (const end of recovery.interrupted) interrupted.push(end);
        if (recovery.replay.length) {
          restored.activeRunIds = recovery.replay.map(item => item.runId);
          restored.activeRunId = restored.activeRunIds[0];
          restored.status = "running";
          recoveryCandidates.push(...recovery.replay.map(item => ({...item, sessionId:session.id})));
        } else if (!recovery.interrupted.length && restored.status === "running") {
          delete restored.activeRunId;
          delete restored.activeRunIds;
          restored.status = restored.queue.length ? "queued" : restored.waitingFor ? "waiting" : "idle";
        }
        return restored;
      });
      const candidate = new SessionCatalog();
      candidate.restore(sessions, saved.application.activeSessionId);
      for (const {event} of interrupted) {
        const session = candidate.get(event.sessionId)!;
        const receipt = await this.journal.commit(session, event, candidate);
        applyRuntimeReceipt(session, receipt);
      }
      if (recoveredHistory) await this.options.persistence.saveSnapshot(candidate.persisted());
      this.catalog = candidate;
      for (const {run} of interrupted) this.runSnapshots.set(run.runId, run);
      this.publish();
      recoveryCandidates.sort((left, right) => left.createdAt - right.createdAt);
      return () => this.recoverRuns(recoveryCandidates);
    }

    await this.createSession(this.options.defaultWorkingDirectory, this.options.defaultProjectAccess);
    return async () => {};
  }

  subscribe(listener: RuntimeListener): () => void {
    this.listeners.add(listener);
    this.notifyObserver("snapshot", listener, this.snapshot());
    return () => this.listeners.delete(listener);
  }

  subscribeEvents(listener: (event: RuntimeEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  subscribeChanges(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  unfinishedRunCount(): number {
    return [...this.runSnapshots.values()].filter(run => !["completed", "cancelled", "failed"].includes(run.status)).length;
  }

  onRunCompleted(listener: RunCompletionListener): () => void {
    this.completionListeners.add(listener);
    return () => this.completionListeners.delete(listener);
  }

  registerLifecycleInterceptor(definition: import("../../core/lifecycle-contracts").LifecycleInterceptorDefinition): () => void {
    return this.lifecycle.register(definition);
  }

  async steer(runId: string, message: string): Promise<SteeringReceipt> {
    const receipt = this.steering.steer(runId, message);
    await this.recordSteeringReceipt(receipt);
    if (receipt.status === "queued") this.steering.interrupt(runId);
    this.publish();
    return cloneOptionalJson(receipt);
  }

  async inject(runId: string, context: Record<string, unknown>): Promise<SteeringReceipt> {
    const receipt = this.steering.inject(runId, context);
    await this.recordSteeringReceipt(receipt);
    this.publish();
    return cloneOptionalJson(receipt);
  }

  async clearSteering(runId: string): Promise<SteeringReceipt[]> {
    const receipts = this.steering.clear(runId);
    for (const receipt of receipts) await this.recordSteeringReceipt(receipt);
    if (receipts.length) this.publish();
    return cloneOptionalJson(receipts);
  }

  listSteering(runId?: string): SteeringReceipt[] {
    return this.steering.snapshot(runId);
  }

  snapshot(): RuntimeSnapshot {
    return cloneOptionalJson({
      productVersion: PRODUCT_VERSION,
      releaseStage: RELEASE_STAGE,
      productBadge: PRODUCT_BADGE,
      activeSessionId: this.catalog.getActiveSessionId(),
      sessions: this.catalog.sorted().map((stored) => {
        const session = this.sessionView(stored);
        const sessionRuns = this.activeRunIdsForSession(session.id);
        const hasRunning = sessionRuns.some((runId) => {
          const status = this.runs.get(runId)?.status;
          return status === "running" || status === "waiting_resource" || status === "recovering" || status === "replaying";
        });
        const hasQueued = sessionRuns.some((runId) => this.runs.get(runId)?.status === "queued");
        const modelUnavailable = this.options.modelAvailability
          ? !this.options.modelAvailability(session.selectedProviderId, session.selectedModel)
          : session.modelUnavailable;
        const withModelState = modelUnavailable === undefined
          ? session
          : { ...session, modelUnavailable };
        if (hasRunning && session.status !== "running") return { ...withModelState, status: "running" as const };
        if (!hasRunning && hasQueued && session.status === "idle") return { ...withModelState, status: "queued" as const };
        return withModelState;
      }),
      runs: [...this.runSnapshots.values()].sort((left, right) => left.createdAt - right.createdAt),
      providers: this.registry.list(),
      permissions: this.permissionPolicy.snapshot(),
      workspaces: this.options.workspaceService?.list() ?? [],
      reviews: this.options.reviewService?.list() ?? [],
      ...(this.options.routingService ? { smartRouting: this.options.routingService.snapshot() } : {}),
      ...(this.options.memoryService ? { memories: this.options.memoryService.snapshot() } : {}),
      ...(this.options.compactionService ? { contextCompaction: this.options.compactionService.snapshot() } : {}),
      composition: this.composition.snapshot("any"),
      steering: { receipts: this.steering.snapshot() },
      lifecycle: { active: this.lifecycle.snapshot().length },
    });
  }

  private sessionView(session: SessionSnapshot): SessionSnapshot {
    if (!this.pendingEnds.size) return session;
    const ends = [...this.pendingEnds.values()].filter(end => end.terminal.sessionId === session.id);
    if (!ends.length) return session;
    const active = this.activeRunIdsForSession(session.id);
    const stopped = ends.every(end => end.terminal.type === "run.cancelled") ? "cancelled" : "failed";
    const status = this.isRunning(session.id) ? "running" : active.length ? "queued" : stopped;
    return { ...session, historyPending: true, status,
      activeRunIds: active.length ? active : undefined, activeRunId: active[0] };
  }

  getSession(sessionId: string): SessionSnapshot | undefined {
    const session = this.catalog.get(sessionId);
    return session && cloneOptionalJson(this.sessionView(session));
  }

  confirmSessionDirectory(): Promise<void> | undefined {
    if (this.catalog.confirmationPending) return this.persistenceWrites.run(() => this.confirmCatalog());
  }

  getSessionRoute(sessionId: string) {
    const session = this.catalog.get(sessionId);
    return session && this.sessionRoute(session);
  }

  listSessionRoutes() {
    return this.catalog.values().map(session => this.sessionRoute(session));
  }

  getSessionMessages(sessionId: string) {
    const session = this.catalog.get(sessionId);
    return session && cloneOptionalJson(session.messages);
  }

  private sessionRoute(stored: SessionSnapshot) {
    const { id, title, workingDirectory, engineId, selectedModel, selectedProviderId, permissionMode, projectAccess,
      status, pinned, unread, createdAt, updatedAt, events } = this.sessionView(stored);
    return { id, title, workingDirectory, engineId, selectedModel, selectedProviderId, permissionMode, status,
      pinned, unread, createdAt, updatedAt, projectAccess:projectAccess && { ...projectAccess }, eventCount:events.length };
  }

  listSessions(): SessionSnapshot[] {
    return cloneOptionalJson(this.catalog.values().map(session => this.sessionView(session)));
  }

  querySessions(query: SessionQuery = {}): SessionQueryResult {
    return querySessions(this.catalog.values().map(session => this.sessionView(session)), query);
  }

  isRunning(sessionId: string): boolean {
    return this.activeRunIdsForSession(sessionId).some((runId) => this.runs.get(runId)?.status === "running");
  }

  listRuns(sessionId?: string): RunSnapshot[] {
    return cloneOptionalJson([...this.runSnapshots.values()]
      .filter((run) => !sessionId || run.sessionId === sessionId)
      .sort((left, right) => left.createdAt - right.createdAt));
  }

  async setMaxConcurrentRuns(value: number): Promise<boolean> {
    if (!isRunConcurrency(value)) return false;
    this.maxConcurrentRuns = value;
    await this.drainRunQueue();
    this.publish();
    return true;
  }

  hasActiveScheduleRun(scheduleId: string): boolean {
    return [...this.runSnapshots.values()].some((run) => run.origin.scheduleId === scheduleId
      && (run.status === "queued" || run.status === "running" || run.status === "waiting_resource" || run.status === "recovering" || run.status === "replaying"));
  }

  async cancelRun(runId: string): Promise<boolean> {
    const control = this.runs.get(runId);
    if (control?.status === "running") {
      const sessionId = this.runSnapshots.get(runId)?.sessionId;
      const session = sessionId ? this.catalog.get(sessionId) : undefined;
      // Queue the audit event first, but never make cancellation wait on disk.
      const requested = session
        ? this.recordRun(session, "interrupt.requested", { runId, requestedAt: this.now() }, runId)
        : Promise.resolve();
      control.controller.abort();
      await requested;
      if (session) await this.recordRun(session, "interrupt.acknowledged", { runId, acknowledgedAt: this.now() }, runId);
      return true;
    }
    const index = this.pendingRuns.findIndex((run) => run.runId === runId);
    if (index < 0) return false;
    const [queued] = this.pendingRuns.splice(index, 1);
    const work = this.finishQueuedCancellation(queued);
    this.runTasks.follow(runId, work);
    await work;
    return true;
  }

  private async finishQueuedCancellation(queued: RunControl): Promise<void> {
    const runId = queued.runId;
    const session = this.catalog.get(this.runSnapshots.get(runId)!.sessionId)!;
    try {
      await this.recordRun(session, "interrupt.requested", { runId, requestedAt: this.now() }, runId);
      await this.recordRun(session, "run.cancelled", { runId }, runId);
      await this.recordRun(session, "interrupt.acknowledged", { runId, acknowledgedAt: this.now() }, runId);
    } catch (error) {
      this.rememberUnconfirmedEnd(session, queued, error, true);
      throw error;
    } finally {
      this.releaseRun(session, queued, "cancelled");
      await this.drainRunQueue();
    }
    await this.notifyCompletion(session, {engineId:sessionAgentEngine(session.engineId), sessionId:session.id,
      runId, origin:queued.origin, status:"cancelled", assistantText:""});
  }

  async selectRun(runId: string): Promise<boolean> {
    return this.runSnapshots.has(runId);
  }

  providerRegistry(): ProviderRegistry {
    return this.registry;
  }

  pendingToolApprovals(): ToolApprovalRequest[] {
    return cloneOptionalJson(this.permissionPolicy.snapshot().pending);
  }

  async resolveToolApproval(
    sessionId: string,
    runId: string,
    callId: string,
    decision: ToolApprovalDecision,
  ): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session || sessionAgentEngine(session.engineId) !== "viniper") return false;
    const resolved = await this.permissionPolicy.resolveRemembered(sessionId, runId, callId, decision);
    if (resolved) this.publish();
    return resolved;
  }

  async createSession(
    workingDirectory = this.options.defaultWorkingDirectory,
    projectAccess?: SessionSnapshot["projectAccess"],
    engineId: AgentEngineId = DEFAULT_AGENT_ENGINE,
    reservedId?: string,
  ): Promise<SessionSnapshot> {
    const session = await this.editCatalog(draft => draft.create(workingDirectory, this.now(), projectAccess, engineId, reservedId));
    return cloneOptionalJson(session);
  }

  async createProjectSession(
    path: string,
    selectedBy: "desktop-picker" | "cli-explicit" = "desktop-picker",
    engineId: AgentEngineId = DEFAULT_AGENT_ENGINE,
    reservedId?: string,
  ): Promise<SessionSnapshot> {
    const projectRoot = await this.canonicalizeProjectRoot(path);
    return this.createSession(projectRoot, { enabled: true, selectedBy }, engineId, reservedId);
  }

  async enableProjectAccess(
    sessionId: string,
    path: string,
    selectedBy: "desktop-picker" | "cli-explicit" = "cli-explicit",
  ): Promise<SessionSnapshot> {
    const session = this.catalog.get(sessionId);
    if (!session) throw new Error("会话不存在；未改变项目工作目录。");
    if (this.hasSessionRuns(sessionId)) throw new Error("会话正在运行；未改变项目工作目录。");
    const projectRoot = await this.canonicalizeProjectRoot(path);
    if (session.projectAccess?.enabled === true && sameProjectRoot(session.workingDirectory, projectRoot)) {
      return cloneOptionalJson(session);
    }
    await this.advanceContextProfile(session, {
      workingDirectory: projectRoot,
      projectAccess: { enabled: true, selectedBy },
    });
    return cloneOptionalJson(session);
  }

  /**
   * Merge non-conflicting sessions from a validated local archive.  The
   * archive service owns validation; Runtime remains the only writer of the
   * canonical session catalog and deliberately never reactivates imported
   * unfinished runs.
   */
  async importSessions(incoming: SessionSnapshot[]): Promise<number> {
    return this.editCatalog(draft => draft.import(incoming));
  }

  async ensureProjectSession(path: string, engineId: AgentEngineId = DEFAULT_AGENT_ENGINE): Promise<SessionSnapshot> {
    const projectRoot = await this.canonicalizeProjectRoot(path);
    const session = await this.editCatalog(draft => {
      const existing = draft.values().find(row => row.projectAccess?.enabled === true
        && sessionAgentEngine(row.engineId) === engineId && sameProjectRoot(row.workingDirectory, projectRoot));
      if (existing) {
        draft.setActive(existing.id);
        return existing;
      }
      return draft.create(projectRoot, this.now(), { enabled: true, selectedBy: "cli-explicit" }, engineId);
    }, true);
    return cloneOptionalJson(session);
  }

  async setActiveSession(sessionId: string): Promise<boolean> {
    return this.editCatalog(draft => draft.setActive(sessionId), true);
  }

  async renameSession(sessionId: string, title: string): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    const nextTitle = title.trim();
    if (!session || this.hasSessionRuns(sessionId) || !nextTitle) return false;
    await this.record(session, "session.updated", { title: nextTitle });
    return true;
  }

  async togglePinned(sessionId: string): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session) return false;
    await this.record(session, "session.updated", { pinned: !session.pinned });
    return true;
  }

  reserveSessionDeletion(sessionId: string, ticket: string): boolean {
    const existing = this.deletingSessions.get(sessionId);
    if (existing) return existing === ticket;
    if (!ticket || !this.catalog.has(sessionId) || this.hasSessionRuns(sessionId)) return false;
    this.deletingSessions.set(sessionId, ticket);
    return true;
  }

  releaseSessionDeletion(sessionId: string, ticket: string): void {
    if (this.deletingSessions.get(sessionId) === ticket) this.deletingSessions.delete(sessionId);
  }

  async deleteSession(sessionId: string, ticket = newId("delete")): Promise<boolean> {
    const confirmation = this.confirmSessionDirectory();
    if (confirmation) await confirmation;
    const held = this.deletingSessions.has(sessionId);
    if (!this.reserveSessionDeletion(sessionId, ticket)) return false;
    try {
      return await this.editCatalog(draft => {
        if (!draft.remove(sessionId)) return false;
        if (!draft.size) draft.create(this.options.defaultWorkingDirectory, this.now(), this.options.defaultProjectAccess);
        return true;
      });
    } finally { if (!held) this.releaseSessionDeletion(sessionId, ticket); }
  }

  async setModel(sessionId: string, selectedModel: string): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session || this.hasSessionRuns(sessionId)) return false;
    const provider = this.registry.list().find((item) => item.id === session.selectedProviderId);
    if (!provider?.available || !provider.models.some((model) => model.id === selectedModel)) return false;
    await this.advanceContextProfile(session, { selectedModel });
    return true;
  }

  async setReasoning(sessionId: string, reasoning = "medium"): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session || this.hasSessionRuns(sessionId) || sessionAgentEngine(session.engineId) !== "viniper") return false;
    if (reasoning !== undefined && reasoning !== "off" && !REASONING_LEVELS.includes(reasoning)) return false;
    if (session.reasoning === reasoning) return true;
    await this.record(session, "session.updated", { reasoning });
    return true;
  }

  async setProviderModel(sessionId: string, providerId: string, selectedModel: string, route?: PreparedProviderRoute): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session || this.hasSessionRuns(sessionId)) return false;
    if (route && (route.modelId !== selectedModel || route.provider.descriptor.id !== providerId)) return false;
    const provider = route?.provider.descriptor ?? this.registry.list().find(item => item.id === providerId);
    if (!provider?.available || !provider.models.some((model) => model.id === selectedModel)) return false;
    if (session.selectedProviderId === providerId && session.selectedModel === selectedModel) return true;
    await this.advanceContextProfile(session, { selectedProviderId: providerId, selectedModel });
    return true;
  }

  async setPermissionMode(sessionId: string, permissionMode: PermissionMode): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session || this.hasSessionRuns(sessionId)) return false;
    if (session.permissionMode === permissionMode) return true;
    await this.record(session, "session.updated", { permissionMode });
    return true;
  }

  async setPermissionAccess(sessionId: string, selection: PermissionAccessSelection): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session || this.hasSessionRuns(sessionId) || sessionAgentEngine(session.engineId) !== "viniper") return false;
    const projectRoot = session.projectAccess?.enabled === true ? session.workingDirectory : undefined;
    const changed = await this.permissionPolicy.setAccess(sessionId, projectRoot, selection);
    if (changed) this.publish();
    return changed;
  }

  async restoreProjectChange(sessionId: string, receiptId: string): Promise<ProjectChangeResult> {
    return restoreSessionProjectChange({
      session: this.catalog.get(sessionId),
      sessionId,
      receiptId,
      hasSessionRuns: this.hasSessionRuns(sessionId),
      projectFilesystem: this.options.projectFilesystem,
      resourceCoordinator: this.resourceCoordinator,
      now: this.now,
      record: (session, type, payload) => this.record(session, type, payload),
    });
  }

  async bumpContextProfile(sessionId: string): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session || this.hasSessionRuns(sessionId)) return false;
    await this.advanceContextProfile(session, {});
    return true;
  }

  async setCoordinationWait(sessionId: string, wait?: CoordinationWait): Promise<boolean> {
    const session = this.catalog.get(sessionId);
    if (!session) return false;
    if (wait) {
      const engineId = sessionAgentEngine(session.engineId);
      if (wait.sessionId !== sessionId || wait.engineId !== engineId || engineScopeOf(wait.id) !== engineId) return false;
    }
    await this.record(session, "session.updated", { waitingFor: wait });
    return true;
  }

  send(intent: AgentIntent): Promise<SendResult>;
  send(intent: AgentIntent & { origin: IntentOrigin }, route: PreparedProviderRoute | undefined): Promise<SendResult>;
  async send(intent: AgentIntent, route?: PreparedProviderRoute): Promise<SendResult> {
    const confirmation = this.confirmSessionDirectory();
    if (confirmation) await confirmation;
    if (this.pendingEnds.size) await this.repairSessionEnds(intent.sessionId);
    const session = this.catalog.get(intent.sessionId);
    const text = intent.text.trim();
    if (!session || !text || this.deletingSessions.has(intent.sessionId)) {
      return { accepted: false, queued: false, reason: "empty-or-missing-session" };
    }
    const engineId = sessionAgentEngine(session.engineId);
    if (intent.engineId && intent.engineId !== engineId) {
      return { accepted: false, queued: false, reason: "engine-owner-mismatch" };
    }
    if (intent.selectedModel !== session.selectedModel || intent.permissionMode !== session.permissionMode) {
      return { accepted: false, queued: false, reason: "stale-session-controls" };
    }
    if (route && (!intent.origin || engineId !== "viniper" || session.selectedProviderId !== route.provider.descriptor.id || session.selectedModel !== route.modelId)) {
      return { accepted: false, queued: false, reason: "stale-session-controls" };
    }
    if (!route && this.options.modelAvailability && !this.options.modelAvailability(session.selectedProviderId, session.selectedModel)) {
      return { accepted: false, queued: false, reason: "model-unavailable-reselect-required" };
    }

    const origin = intent.origin ?? { kind: "user" as const };
    // Preserve the original implicit same-session queue for ordinary typed input.
    // Explicit origins are scheduler/delegation boundaries and become independent runs.
    const documentContext = intent.documentContext
      ?? (intent.attachments?.length ? [intent.userText ?? text, ...intent.attachments].join("\n") : undefined);
    if (intent.origin === undefined && this.hasSessionRuns(session.id)) {
      if (session.queue.length >= this.maxSessionQueue) {
        return { accepted: false, queued: false, reason: "session-queue-saturated" };
      }
      const queue = enqueueIntent(session, text, this.now(), origin, {
        workspaceMode: intent.workspaceMode,
        reviewPolicy: intent.reviewPolicy,
        commitRequested: intent.commitRequested,
        memoryEnabled: intent.memoryEnabled,
        planning: intent.planning,
        userText: intent.userText,
        roomTranscript: intent.roomTranscript,
        roomHistory: intent.roomHistory,
        documentContext,
        hostInstructions: intent.hostInstructions,
      });
      await this.record(session, "queue.updated", { queue });
      return { accepted: true, queued: true };
    }

    if (this.pendingRunCount(engineId) >= this.maxPendingRuns && this.activeRunCount(engineId) >= this.maxConcurrentRuns) {
      return { accepted: false, queued: false, reason: "runtime-queue-saturated" };
    }
    const runId = engineScopedId(engineId, "run", newId("run"));
    const control: RunControl = {
      runId,
      controller: new AbortController(),
      origin,
      text,
      status: "queued",
      createdAt: this.now(),
      workspaceMode: intent.workspaceMode,
      reviewPolicy: intent.reviewPolicy,
      commitRequested: intent.commitRequested,
      preparedRoute: route,
      routing: route && this.routingService.submittedRoute(route),
      routingRequest: intent.routing,
      memoryEnabled: intent.memoryEnabled,
      planning: intent.planning,
      userText: intent.userText,
      roomTranscript: intent.roomTranscript,
      roomHistory: intent.roomHistory,
      documentContext,
      hostInstructions: intent.hostInstructions,
    };
    this.registerRun(session, control);
    const queued = await this.startOrQueueRun(session, control);
    return { accepted: true, queued, ...(intent.origin ? { runId } : {}) };
  }

  async cancel(sessionId: string): Promise<boolean> {
    const run = [...this.runs.values()].find((item) =>
      this.runSnapshots.get(item.runId)?.sessionId === sessionId && item.status === "running");
    if (run) return this.cancelRun(run.runId);
    const queued = this.pendingRuns.find((item) => this.runSnapshots.get(item.runId)?.sessionId === sessionId);
    return queued ? this.cancelRun(queued.runId) : false;
  }

  async flushPersistence(): Promise<void> {
    try {
      await this.runTasks.drain(id => this.settleRunPersistence(id), this.pendingEnds.keys());
      await this.confirmSessionDirectory();
    }
    finally { await this.persistenceWrites.settled(); }
  }

  async flushRunPersistence(runId: string): Promise<void> {
    if (!this.runSnapshots.has(runId)) throw new Error("Unknown Harness run persistence barrier");
    try { await this.settleRunPersistence(runId); }
    finally { await this.persistenceWrites.settled(); }
  }

  private async settleRunPersistence(runId: string): Promise<void> {
    try { await this.runTasks.wait(runId); }
    catch (error) {
      if (!this.pendingEnds.has(runId)) throw error;
      try { await this.repairRunEnd(runId); }
      catch { throw error; }
      return;
    }
    if (this.pendingEnds.has(runId)) await this.repairRunEnd(runId);
  }

  private launchRun(session: SessionSnapshot, control: RunControl): void {
    const work = this.runInput(session, control).catch(async error => {
      if (this.runs.get(control.runId) !== control) throw error;
      this.rememberUnconfirmedEnd(session, control, error);
      this.releaseRun(session, control, "failed");
      await this.drainRunQueue();
      throw new Error("本轮执行已停止，历史结束状态尚未确认。请核对已有正文和工具结果。", {cause: error});
    });
    this.runTasks.follow(control.runId, work);
  }

  private async runInput(session: SessionSnapshot, control: RunControl): Promise<void> {
    const engineId = sessionAgentEngine(session.engineId);
    const { runId: effectiveRunId, text, origin } = control;
    const assistantMessageId = engineScopedId(engineId, "item", newId("message"));
    control.status = "running";
    this.updateRunSnapshot(control, "running");
    if (engineId === "viniper") {
      this.permissionPolicy.freezeRun(
        session.id,
        effectiveRunId,
        session.projectAccess?.enabled ? session.workingDirectory : undefined,
      );
    }
    const extensionSnapshot = this.options.extensionSnapshotProvider?.();
    const routing = control.routing ?? this.options.routingService?.decide({
      origin,
      providerId: session.selectedProviderId,
      modelId: session.selectedModel,
    }, control.routingRequest) ?? {
      mode: "fixed" as const,
      enabled: false,
      eligible: false,
      fallback: false as const,
      providerId: session.selectedProviderId,
      modelId: session.selectedModel,
      label: `${session.selectedProviderId} · ${session.selectedModel}`,
      capabilities: [],
      cacheImpact: "unknown" as const,
      reason: "沿用会话固定 Provider 与模型。",
      frozenAt: this.now(),
    };
    control.routing = routing;
    control.providerSnapshot = control.providerSnapshot ?? {
      providerId: routing.providerId,
      profileId: routing.providerId,
      modelId: routing.modelId,
      permissionMode: session.permissionMode,
      reasoning: session.reasoning,
    } satisfies FrozenProviderSnapshot;
    this.updateRunSnapshot(control, "running");

    let assistantText = "";
    let cancelled = false;
    let failure: RuntimeErrorEnvelope | undefined;
    let providerUsage: TokenUsage | undefined;
    let workspaceId: string | undefined;
    let workspaceRoot: string | undefined = session.projectAccess?.enabled ? session.workingDirectory : undefined;
    let providerRequest: ProviderRequest | undefined;
    try {
      // A setting change while preparing the workspace applies to subsequent runs.
      const viniperProvider = engineId === "viniper" ? control.preparedRoute?.provider ?? this.registry.find(routing.providerId, routing.modelId) : undefined;
      const provider = engineId === "viniper" ? viniperProvider : this.claudeCodeEngineAdapter;
      if (control.recovery) {
        await this.recordRun(session, "run.recovering", { runId: effectiveRunId, recovery: "crash-replay" }, effectiveRunId);
        await this.recordRun(session, "run.replaying", { runId: effectiveRunId, policy: "unknown-may-repeat" }, effectiveRunId);
      } else {
        await this.recordRun(session, "run.started", {
          runId: effectiveRunId,
          origin,
          inputText: text,
          permissionMode: session.permissionMode,
          projectAccess: session.projectAccess?.enabled === true,
        }, effectiveRunId);
        const userMessage: AgentMessage = {
          id: engineScopedId(engineId, "item", newId("message")),
          engineId,
          sessionId: session.id,
          role: "user",
          text,
          createdAt: this.now(),
          status: "completed",
        };
        await this.record(session, "message.user", { message: userMessage, origin, runId: effectiveRunId });
        await this.recordRun(session, "run.checkpoint", { runId: effectiveRunId, phase: "run", status: "started" }, effectiveRunId);
      }
      if (!provider) {
        throw new Error(engineId === "viniper"
          ? `本次运行选定的模型服务 '${routing.providerId}' 已不可用，请重新选择。`
          : "CLAUDE_CODE_ENGINE_ADAPTER_UNAVAILABLE");
      }
      if (session.projectAccess?.enabled && this.options.workspaceService) {
        const preparation = await this.options.workspaceService.prepare({
          mode: control.workspaceMode ?? "auto",
          projectRoot: session.workingDirectory,
          runId: effectiveRunId,
          requiresIsolation: control.workspaceMode === "isolated",
          sharedCommitRequested: control.commitRequested,
        });
        workspaceId = preparation.workspaceId;
        control.workspaceId = workspaceId;
        workspaceRoot = preparation.root;
        await this.record(session, "workspace.updated", {
          workspaceId,
          runId: effectiveRunId,
          status: preparation.status,
          mode: preparation.mode,
          reason: preparation.reason,
        });
        await this.recordRun(session, "run.checkpoint", {
          runId: effectiveRunId,
          phase: "workspace",
          status: preparation.status === "blocked" ? "failed" : "succeeded",
        }, effectiveRunId);
        if (preparation.status === "blocked") throw new Error(preparation.reason ?? "工作区准备失败。");
      }
      const projectInstructions = await this.loadProjectInstructions(session, workspaceRoot);
      const localPolicy = viniperProvider?.runtimePolicyFor?.(control.providerSnapshot!.modelId);
      if (projectInstructions.status.status === "error") {
        throw new Error(projectInstructions.status.message);
      }
      const compositionPlan = this.composition.compileForRun({
        host: "any",
        sessionScope: session.projectAccess?.enabled === true ? "project" : "all",
      });
      // Generic Viniper requests receive absolute-path file tools and the
      // native platform terminal. Project/git/workspace/review tools remain
      // project-owned and are advertised only after a project is selected.
      const registeredToolDefinitions = engineId === "viniper"
        ? stableContextTools(
          this.toolRegistry.descriptorsForRun(extensionSnapshot).filter((tool) =>
            session.projectAccess?.enabled === true
            || !isProjectScopedTool(tool.name)
            || tool.name.startsWith("terminal.")),
        )
        : [];
      const availableTools = compositionPlan.enabled.some((item) => item.id === "code-mode.worker")
        ? registeredToolDefinitions
        : registeredToolDefinitions.filter((tool) => tool.name !== "run_code");
      // A follow-up can refer to an earlier document without repeating its
      // filename. Keep its specialized tools for the retained conversation;
      // explicit restrictions still come only from the current user turn.
      const previousHints = session.providerHistory.filter(entry => entry.role === "user").flatMap(entry =>
        entry.documentHints ?? entry.items.flatMap(item => item.type === "text" ? legacyDocumentHints(item.text) : []));
      const previousToolNames = session.providerHistory.filter(entry => entry.role === "assistant").flatMap(entry =>
        entry.items.flatMap(item => item.type === "tool-call" ? [item.name] : []));
      const previousSessionTools = session.cachePlan?.stableSegments?.find(s => s.name === "tool-schemas")?.text
        ? (() => {
            try {
              const parsed = JSON.parse(session.cachePlan.stableSegments.find(s => s.name === "tool-schemas")!.text);
              return Array.isArray(parsed) ? parsed.map((t: any) => String(t?.name || "")).filter(Boolean) : [];
            } catch { return []; }
          })()
        : [];
      const userRequest = control.userText ?? text;
      const documentContext = control.documentContext ?? userRequest;
      const sessionHints = new Set([...documentHints(documentContext), ...previousHints]);
      const turnTools = control.planning ? availableTools.filter((tool) => tool.readOnly) : availableTools;
      const rawInlineExercise = isInlineMathExercise(documentContext);
      // Keep tool declarations monotonically stable across multi-turn local
      // sessions once non-math workspace tools have been advertised.
      const hadWorkspaceTools = Boolean(
        localPolicy && !control.roomTranscript && session.providerHistory.length > 0
        && previousSessionTools.some((name) => !name.startsWith("math.")),
      );
      const inlineExercise = rawInlineExercise && !hadWorkspaceTools;
      const baseTurnTools = localPolicy
        ? filterLocalModelTools(turnTools, userRequest, [...previousToolNames, ...(hadWorkspaceTools ? previousSessionTools : [])])
        : turnTools;
      const candidates = inlineExercise
        ? baseTurnTools.filter(tool => tool.name.startsWith("math."))
        : baseTurnTools;
      const retainedRelevantTools = localPolicy && !control.roomTranscript && session.providerHistory.length > 0
        ? previousSessionTools
        : [];
      const toolDefinitions = engineId === "viniper" ? toolsForCurrentTurn(userRequest,
        relevantFileTools(documentContext, candidates, localPolicy?.visionEnabled, [...previousHints], retainedRelevantTools)) : [];
      const enabledSkills = engineId === "viniper"
        ? stableContextSkills(await (this.options.skillLoader?.loadForRun(session.id) ?? Promise.resolve([])))
        : [];
      const roomProvidesHistory = Boolean(control.roomTranscript && rawInlineExercise && !control.recovery);
      if (!localPolicy && !roomProvidesHistory) await this.options.compactionService?.maybeCompact({
        sessionId: session.id,
        providerId: control.providerSnapshot!.providerId,
        modelId: control.providerSnapshot!.modelId,
        history: session.providerHistory,
      });
      // For a self-contained room exercise the host has already included the visible
      // discussion. Replaying previous native tool transcripts would duplicate it.
      const projectHistory = () => this.options.compactionService?.projectHistory(session.id, session.providerHistory,
        control.providerSnapshot!.providerId, control.providerSnapshot!.modelId) ?? session.providerHistory;
      const contextHistory = roomProvidesHistory ? [] : projectHistory();
      const memoryEntries = engineId === "viniper" ? (this.options.memoryService?.selectForInjection({
        sessionId: session.id,
        projectRoot: session.projectAccess?.enabled ? session.workingDirectory : undefined,
        queryText: text,
        enabled: control.memoryEnabled !== false,
        maxEntries: 8,
        maxChars: 4_000,
        excludeAutomaticSessionCapture: true,
      }) ?? []) : [];
      const memoryText = memoryEntries.length > 0
        ? `\n\n可用记忆（来源与作用域已由应用记录）：\n${memoryEntries.map((entry) => `- [${entry.source}/${entry.scope}] ${entry.text}`).join("\n")}`
        : "";
      // Dynamic per-query memories are appended to the live turn copy for local
      // or multi-turn conversations so the system segment remains byte-identical.
      const keepMemoryOutOfSystem = Boolean(memoryText && (localPolicy || contextHistory.length > 0));
      const contextProfile = buildContextProfile({
        generation: session.cachePlan.profileGeneration,
        providerId: control.providerSnapshot!.providerId,
        modelId: control.providerSnapshot!.modelId,
        tools: toolDefinitions,
        enabledSkills,
        history: contextHistory,
        // Absolute file tools need the same directory as the native terminal.
        // Only the matched local deployment receives this host path context.
        ...(localPolicy ? { taskDirectory: workspaceRoot ?? session.workingDirectory } : {}),
        ...(control.hostInstructions ? { hostInstructions: control.hostInstructions } : {}),
        projectInstructions: `${projectInstructions.text ?? ""}${keepMemoryOutOfSystem ? "" : memoryText}${control.planning ? "\n\n本轮为规划模式：只读调研，给出可执行的方案、取舍和验证方法。不得修改文件、运行有副作用命令或启动其他执行任务。完成方案后等待用户选择开始实施。" : ""}`,
        ...(engineId === "viniper" && !control.planning && sessionHints.has("animated-svg")
          && toolDefinitions.some(t => t.name === "file.edit") && toolDefinitions.some(t => t.name === "file.write")
          ? { animatedSvg: { chunkTokens: localPolicy?.animatedSvgChunkTokens } } : {}),
        taskWorkflow: engineId === "viniper" && !(localPolicy && (inlineExercise || !toolDefinitions.length)),
      });
      const cachePlan = buildCachePlan(text, contextProfile);
      control.providerSnapshot = {
        ...control.providerSnapshot!,
        tools: cloneOptionalJson(toolDefinitions),
        cachePlan: cloneOptionalJson(cachePlan),
        contextProfile: cloneOptionalJson(contextProfile),
      };
      const frozenContext = freezeRunContext({
        runId: effectiveRunId,
        sessionId: session.id,
        provider: cloneOptionalJson(control.providerSnapshot),
        composition: compositionPlan,
        toolDescriptors: cloneOptionalJson(toolDefinitions),
        skills: enabledSkills.map((skill) => ({
          id: skill.id,
          version: (skill as LoadedSkill & { version?: string }).version ?? "unversioned",
          body: skill.body,
          name: skill.name,
          description: skill.description,
          source: skill.source,
        })),
        extensions: Object.fromEntries(Object.entries(extensionSnapshot ?? {}).map(([id, entry]) => [id, {
          version: entry.version,
          trusted: entry.trusted,
          enabled: entry.enabled,
          tools: [...entry.tools],
        }])),
        projectInstructions: {
          status: projectInstructions.status.status === "loaded"
            ? "loaded"
            : "not-configured",
          text: projectInstructions.text,
          // Canonical provenance stays in the local instruction status. This
          // frozen context also reaches Provider/review adapters and should
          // identify the instruction file without exporting a host path.
          source: projectInstructions.status.canonicalPath ? "AGENTS.md" : undefined,
        },
        permission: { mode: session.permissionMode },
        review: { policy: control.reviewPolicy ?? "off" },
        cache: {
          stablePrefix: cachePlan.reusablePrefix,
          generation: contextProfile.generation,
          plan: cachePlan,
          profile: contextProfile,
        },
        workflow: { enabled: compositionPlan.enabled.some((item) => item.id === "workflow.engine") },
        steering: { inboxId: effectiveRunId, enabled: true },
      });
      control.frozenContext = frozenContext;
      this.updateRunSnapshot(control, "running");
      await this.recordRun(session, "session.updated", { cachePlan, unread: false }, effectiveRunId);
      await this.options.tokenLedger.start(engineId, effectiveRunId, session.id, cachePlan.reusablePrefix + text);
      let roomHistory: ProviderHistoryEntry[] | undefined;
      if (!control.recovery) {
        const userHistoryEntry: ProviderHistoryEntry = {
          documentHints: documentHints(documentContext),
          id: engineScopedId(engineId, "item", newId("provider-user")),
          role: "user",
          items: [{ type: "text", text }],
        };
        if (roomProvidesHistory) roomHistory = [userHistoryEntry];
        await this.record(session, "provider.history.appended", { entries: [userHistoryEntry], runId: effectiveRunId });
      }

      let thinkingActivityId = engineScopedId(engineId, "item", newId("thinking"));
      const rawRequestHistory = roomHistory ?? projectHistory();
      const outgoingHistory = keepMemoryOutOfSystem
        ? rawRequestHistory.map((entry, idx) =>
            idx === rawRequestHistory.length - 1 && entry.role === "user"
              ? {
                  ...entry,
                  items: entry.items.map((item, itemIdx) =>
                    itemIdx === entry.items.length - 1 && item.type === "text"
                      ? { ...item, text: `${item.text}${memoryText}` }
                      : item),
                }
              : entry)
        : rawRequestHistory;
      providerRequest = {
        engineId,
        sessionId: session.id,
        // The native Claude adapter needs a local cwd; cloud Providers do
        // not. Project tools retain their separately authorized root.
        ...(engineId === "claude-code" ? { workingDirectory: workspaceRoot ?? session.workingDirectory } : {}),
        runId: effectiveRunId,
        profileId: control.providerSnapshot!.profileId,
        selectedModel: control.providerSnapshot!.modelId,
        permissionMode: session.permissionMode,
        reasoning: control.providerSnapshot!.reasoning,
        currentUserText: control.userText ?? text,
        roomHistory: control.roomHistory,
        history: outgoingHistory,
        tools: engineId === "viniper" ? toolDefinitions : [],
        cachePlan,
        contextProfile,
        frozenRunContext: frozenContext,
      };
      let lastEstimatedUsageAt = 0;
      const onProviderEvent = async (providerEvent: import("../../core/provider-contracts").ProviderEvent): Promise<void> => {
        if (providerEvent.kind === "usage.estimated") {
          this.options.tokenLedger.updateEstimate(engineId, effectiveRunId, providerEvent.usage);
          await this.recordTurnUsage(session, effectiveRunId);
          return;
        }
        if (providerEvent.kind === "usage.completed") {
          providerUsage = addProviderUsage(providerUsage, providerEvent.usage);
          return;
        }
        await projectProviderEvent(providerEvent, {
          session,
          assistantMessageId,
          thinkingActivityId,
          now: this.now,
          providerLabel: provider.descriptor.name,
          appendText: (delta) => {
            assistantText += delta;
            this.options.tokenLedger.estimateOutput(engineId, effectiveRunId, assistantText);
          },
          emit: (type, payload) => this.recordRun(session, type, payload, effectiveRunId),
        });
        if (providerEvent.kind === "text.delta" && this.now() - lastEstimatedUsageAt >= 250) {
          lastEstimatedUsageAt = this.now();
          await this.recordTurnUsage(session, effectiveRunId);
        }
      };
      await this.recordRun(session, "run.checkpoint", {
        runId: effectiveRunId,
        phase: "provider",
        status: "started",
        compositionRevision: frozenContext.composition.revision,
      }, effectiveRunId);
      if (!viniperProvider) {
        await this.claudeCodeEngineAdapter!.run({
          request: providerRequest,
          signal: control.controller.signal,
          onProviderAttempt: async (ordinal) => {
            control.providerAttempt = { attempt: ordinal, maxAttempts: 1, status: "running" };
            this.updateRunSnapshot(control, "running");
            this.publish();
            await this.recordRun(session, "run.checkpoint", {
              runId: effectiveRunId,
              phase: "provider",
              status: "started",
              providerBudget: { ordinal, limit: 1, remaining: 0 },
            }, effectiveRunId);
          },
          onProviderEvent,
        });
      } else {
        await this.viniperEngineAdapter.run({
        provider: viniperProvider,
        request: providerRequest,
        toolRegistry: this.toolRegistry,
        projectRoot: workspaceRoot,
        taskDirectory: workspaceRoot ?? session.workingDirectory,
        authorizationProjectRoot: session.projectAccess?.enabled ? session.workingDirectory : undefined,
        workspaceId,
        commitRequested: control.commitRequested,
        extensionSnapshot,
        frozenRunContext: frozenContext,
        permissionPolicy: this.permissionPolicy,
        lifecycle: this.lifecycle,
        steering: this.steering,
        codeSubcallInvoker: (input) => this.executeCodeSubcall(input, {
          provider: viniperProvider,
          taskDirectory: workspaceRoot ?? session.workingDirectory,
          projectRoot: workspaceRoot,
          workspaceId,
          commitRequested: control.commitRequested,
          providerSnapshot: frozenContext.provider,
          extensionSnapshot,
          frozenRunContext: frozenContext,
        }),
        resourceCoordinator: this.resourceCoordinator,
        artifactService: this.options.artifactService,
        runId: effectiveRunId,
        // A successful batch closes the calculation phase of a standalone exercise.
        // An explicit request for tools, an attachment, or a document task retains the ordinary loop.
        ...(rawInlineExercise && localPolicy ? { finishRepeatedArithmetic: true, finishRoomArithmetic: roomProvidesHistory, completesVerification: (call: ProviderToolCallItem, result: ProviderToolResultItem) =>
          call.name === "math.quadratic.check" && !result.isError } : {}),
        // Local deployment limits come from its host-owned contract. Explicit
        // acceptance overrides still take precedence; cloud defaults stay bounded.
        ...(localPolicy ? { maxRounds: localPolicy.maxIterations, noProgressLimit: 3, trackReads: true } : {}),
        maxProviderRequests: resolveProviderRequestLimit(
          session.permissionMode,
          { ...(localPolicy ? { review: localPolicy.maxIterations, fullAccess: localPolicy.maxIterations } : {}), ...this.options.providerRequestLimits },
        ),
        ...(session.permissionMode === "review" ? {
          reviewPlan: buildReviewExecutionPlan(effectiveRunId),
        } : {}),
        signal: control.controller.signal,
        now: this.now,
        onProviderAttempt: async (attempt, budget) => {
          // A tool continuation is a new reasoning phase. Reusing a completed
          // activity makes the desktop's replay filter discard genuine deltas.
          thinkingActivityId = engineScopedId(engineId, "item", newId("thinking"));
          control.providerAttempt = { attempt, maxAttempts: 5, status: "running" };
          this.updateRunSnapshot(control, "running");
          this.publish();
          await this.recordRun(session, "run.checkpoint", {
            runId: effectiveRunId,
            phase: "provider",
            status: "started",
            providerBudget: budget,
          }, effectiveRunId);
        },
        onProviderRetry: ({ attempt, error }) => {
          control.providerAttempt = {
            attempt,
            maxAttempts: 5,
            status: "waiting",
            ...(error instanceof ProviderTransportError ? { errorKind: error.kind } : {}),
          };
          this.updateRunSnapshot(control, "running");
          this.publish();
        },
        providerRetryDelayMs: (retryNumber) => 2000 * (2 ** Math.max(0, retryNumber - 1)),
        appendHistory: (entries) => this.recordRun(session, "provider.history.appended", { entries }, effectiveRunId),
        emit: async (type, payload) => {
          await this.recordRun(session, type, payload, effectiveRunId);
          const diff = type === "tool.completed" ? turnDiffFromToolPayload(payload) : undefined;
          if (diff) await this.recordRun(session, "turn.diff.updated", { runId: effectiveRunId, diff }, effectiveRunId);
          if (type === "tool.requested" || type === "interaction.requested") {
            await this.recordRun(session, "run.checkpoint", {
              runId: effectiveRunId,
              phase: type === "tool.requested" ? "tool" : "approval",
              status: "started",
            }, effectiveRunId);
          } else if (type === "tool.completed" || type === "tool.failed" || type === "tool.cancelled" || type === "interaction.resolved") {
            await this.recordRun(session, "run.checkpoint", {
              runId: effectiveRunId,
              phase: type.startsWith("tool") ? "tool" : "approval",
              status: type.endsWith("failed") ? "failed" : "succeeded",
            }, effectiveRunId);
          }
        },
        onProviderEvent,
      });
      }
      control.providerAttempt = {
        ...(control.providerAttempt ?? { attempt: 1, maxAttempts: 5 }),
        status: "succeeded",
      };
      this.updateRunSnapshot(control, "running");
      await this.recordRun(session, "run.checkpoint", { runId: effectiveRunId, phase: "provider", status: "succeeded" }, effectiveRunId);
      if (workspaceId && this.options.workspaceService && viniperProvider && providerRequest) {
        await finishWorkspaceRun({
          session,
          runId: effectiveRunId,
          workspaceId,
          reviewPolicy: control.reviewPolicy ?? "off",
          provider: viniperProvider,
          request: providerRequest,
          signal: control.controller.signal,
          frozenContext: control.frozenContext,
          workspaceService: this.options.workspaceService,
          reviewService: this.options.reviewService,
          record: (target, type, payload) => this.record(target, type, payload),
          recordRun: (target, type, payload, targetRunId) => this.recordRun(target, type, payload, targetRunId),
        });
      }
    } catch (error) {
      if (control.controller.signal.aborted) {
        cancelled = true;
      } else {
        failure = runtimeErrorEnvelope(error, {
          code: error instanceof ProviderTransportError ? `PROVIDER_${error.kind.toUpperCase()}` : "RUN_EXECUTION_FAILED",
          phase: "provider", retryable: error instanceof ProviderTransportError,
          engineId, sessionId: session.id, turnId: effectiveRunId,
        });
        if (control.providerAttempt) {
          control.providerAttempt = {
            ...control.providerAttempt,
            status: "failed",
            ...(error instanceof ProviderTransportError ? { errorKind: error.kind } : {}),
          };
          this.updateRunSnapshot(control, "running");
        }
        await this.recordRun(session, "run.checkpoint", { runId: effectiveRunId, phase: "provider", status: "failed" }, effectiveRunId);
      }
    }

    if (providerUsage) await this.options.tokenLedger.reconcile(engineId, effectiveRunId, providerUsage);
    else await this.options.tokenLedger.finishUnreconciled(engineId, effectiveRunId);
    await this.recordTurnUsage(session, effectiveRunId, true);
    let terminalStatus: RunStatus = cancelled ? "cancelled" : failure ? "failed" : "completed";
    await this.dispatchLifecycle(session, effectiveRunId, "run/pre-stop", {
      status: terminalStatus,
      assistantText,
    });
    if (cancelled) {
      if (assistantText) await this.recordRun(session, "message.cancelled", { messageId: assistantMessageId }, effectiveRunId);
      await this.recordRun(session, "run.cancelled", { runId: effectiveRunId }, effectiveRunId);
    } else if (!failure) {
      try {
        await this.completeSuccessfulTurn(session, control, assistantMessageId, assistantText);
      } catch (error) {
        if (!(error instanceof EventCommitError) || !error.confirmedAbsent) throw error;
        terminalStatus = "failed";
        failure = { ...error.envelope, message: "本轮结束信息未能写入。请核对已有正文和工具结果。" };
      }
    }
    if (failure) {
      await this.recordRun(session, "runtime.error", { error: failure }, effectiveRunId);
      await this.recordRun(session, "run.failed", {
        runId: effectiveRunId,
        activity: {
          id: engineScopedId(engineId, "item", newId("error")),
          engineId,
          sessionId: session.id,
          kind: "error",
          title: failure.phase === "persistence" ? "运行结束状态保存失败" : `${routing.providerId === "demo" ? "Demo Provider" : "Provider"} 运行失败`,
          detail: failure.message,
          status: "failed",
          runId: effectiveRunId,
          createdAt: this.now(),
        },
      }, effectiveRunId);
    }
    await this.dispatchLifecycle(session, effectiveRunId, "run/completed", {
      status: terminalStatus,
      assistantText,
    });

    this.releaseRun(session, control, terminalStatus);
    await this.notifyCompletion(session, {engineId, runId: effectiveRunId, sessionId: session.id,
      origin, status: terminalStatus, assistantText});
    const { next, remaining } = takeNextIntent(session);
    if (next) {
      await this.record(session, "queue.updated", { queue: remaining });
      const nextControl: RunControl = {
        runId: engineScopedId(sessionAgentEngine(session.engineId), "run", newId("run")),
        controller: new AbortController(),
        origin: next.origin ?? { kind: "user" },
        text: next.text,
        userText: next.userText,
        roomTranscript: next.roomTranscript,
        roomHistory: next.roomHistory,
        documentContext: next.documentContext,
        hostInstructions: next.hostInstructions,
        status: "queued",
        createdAt: this.now(),
        workspaceMode: next.workspaceMode,
        memoryEnabled: next.memoryEnabled,
        planning: next.planning,
        reviewPolicy: next.reviewPolicy,
        commitRequested: next.commitRequested,
      };
      this.registerRun(session, nextControl);
      await this.startOrQueueRun(session, nextControl);
    }
    await this.drainRunQueue();
  }

  private releaseRun(session: SessionSnapshot, control: RunControl, status: RunStatus): void {
    this.runs.delete(control.runId);
    this.removeSessionRun(session.id, control.runId);
    control.status = status;
    this.updateRunSnapshot(control, status);
    if (sessionAgentEngine(session.engineId) === "viniper") this.permissionPolicy.cancelRun(control.runId);
    this.publish();
  }

  private async notifyCompletion(session: SessionSnapshot, completion: RunCompletion): Promise<void> {
    const listenerResults = await Promise.allSettled(
      [...this.completionListeners].map((listener) => Promise.resolve().then(() => listener(completion))),
    );
    for (const result of listenerResults) {
      if (result.status === "fulfilled") continue;
      await this.recordRun(session, "run.listener-failed", {
        activity: {
          id: engineScopedId(sessionAgentEngine(session.engineId), "item", newId("listener-error")),
          engineId: completion.engineId,
          sessionId: session.id,
          kind: "error",
          title: "运行后续处理失败",
          detail: result.reason instanceof Error ? result.reason.message : String(result.reason),
          status: "failed",
          runId: completion.runId,
          createdAt: this.now(),
        },
      }, completion.runId);
    }
  }

  private rememberUnconfirmedEnd(session: SessionSnapshot, control: RunControl, error: unknown, cancelled = false): void {
    const runId = control.runId;
    this.pendingEnds.set(runId, this.journal.pendingEnd(session, runId, error, cancelled));
    const run = this.runSnapshots.get(runId)!;
    this.runSnapshots.set(runId, { ...run, historyPending: true });
  }

  private async repairSessionEnds(sessionId?: string): Promise<void> {
    for (const [runId, end] of this.pendingEnds) {
      if (sessionId === undefined || end.terminal.sessionId === sessionId) await this.repairRunEnd(runId);
    }
  }

  private async repairRunEnd(runId: string): Promise<void> {
    const completion = await this.withConfirmedCatalog(async (): Promise<RunCompletion | undefined> => {
      const end = this.pendingEnds.get(runId);
      if (!end) return;
      const session = this.catalog.get(end.terminal.sessionId)!;
      const status = await this.journal.confirmEnd(session, end, receipt => this.projectReceipt(session, receipt));
      const { historyPending: _pending, ...run } = this.runSnapshots.get(runId)!;
      this.runSnapshots.set(runId, { ...run, status, updatedAt: this.now() });
      this.steering.markRun(runId, status);
      this.pendingEnds.delete(runId);
      this.publish();
      const answer = session.messages.filter(message => message.turnId === runId && message.role === "assistant").at(-1);
      return {engineId:run.engineId, runId, sessionId:session.id, origin:run.origin, status, assistantText:answer?.text ?? ""};
    });
    if (completion) await this.notifyCompletion(this.catalog.get(completion.sessionId)!, completion);
  }

  private async completeSuccessfulTurn(session: SessionSnapshot, control: RunControl, assistantMessageId: string, assistantText: string): Promise<void> {
    const engineId = sessionAgentEngine(session.engineId);
    const runId = control.runId;
    await this.recordRun(session, "message.completed", {
      messageId: assistantMessageId,
      text: assistantText,
      createdAt: this.now(),
    }, runId);
    if (this.catalog.getActiveSessionId() !== session.id) {
      await this.recordRun(session, "session.updated", { unread: true }, runId);
    }
    if (engineId === "viniper" && this.options.memoryService && control.memoryEnabled !== false && assistantText.trim()) {
      try {
        await this.options.memoryService.captureSession(
          session.id,
          session.projectAccess?.enabled ? session.workingDirectory : undefined,
          assistantText.slice(0, 1_000),
        );
      } catch (error) {
        // Automatic capture is a post-run convenience. Its storage failure
        // must remain visible without stranding the completed run's slot or
        // preventing already accepted user intents from leaving the queue.
        await this.recordRun(session, "run.listener-failed", {
          stage: "automatic-memory",
          activity: {
            id: engineScopedId(engineId, "item", newId("memory-error")),
            engineId, sessionId: session.id, runId,
            kind: "error", title: "自动记忆保存失败",
            detail: errorMessage(error),
            status: "failed", createdAt: this.now(),
          },
        }, runId);
      }
    }
    // Emit terminal completion only after automatic capture has reported
    // success or its nonfatal warning to this run's existing subscribers.
    await this.recordRun(session, "run.completed", { runId }, runId);
  }

  private registerRun(session: SessionSnapshot, control: RunControl): void {
    this.runTasks.register(control.runId);
    this.runs.set(control.runId, control);
    const sessionRunIds = this.sessionRuns.get(session.id) ?? new Set<string>();
    sessionRunIds.add(control.runId);
    this.sessionRuns.set(session.id, sessionRunIds);
    this.runSnapshots.set(control.runId, {
      engineId: sessionAgentEngine(session.engineId),
      runId: control.runId,
      turnId: control.runId,
      sessionId: session.id,
      origin: { ...control.origin },
      text: control.text,
      status: control.status,
      createdAt: control.createdAt,
      updatedAt: control.createdAt,
      ...(control.providerSnapshot ? { providerSnapshot: cloneOptionalJson(control.providerSnapshot) } : {}),
      ...(control.frozenContext ? { compositionRevision: control.frozenContext.composition.revision } : {}),
      ...(control.routing ? { routing: cloneOptionalJson(control.routing) } : {}),
      ...(control.providerAttempt ? { providerAttempt: cloneOptionalJson(control.providerAttempt) } : {}),
    });
    this.steering.markRun(control.runId, control.status);
  }

  private async startOrQueueRun(session: SessionSnapshot, control: RunControl): Promise<boolean> {
    const engineId = sessionAgentEngine(session.engineId);
    if (this.activeRunCount(engineId) >= this.maxConcurrentRuns) {
      control.status = "queued";
      control.queueCommitPending = true;
      this.pendingRuns.push(control);
      this.updateRunSnapshot(control, "queued", "capacity");
      try {
        await this.recordRun(session, "run.queued", {
          runId: control.runId, origin: control.origin, reason: "capacity", inputText: control.userText ?? control.text,
        }, control.runId);
      } catch (error) {
        const index = this.pendingRuns.indexOf(control);
        if (index >= 0) {
          this.pendingRuns.splice(index, 1);
          this.runs.delete(control.runId);
          this.removeSessionRun(session.id, control.runId);
          this.updateRunSnapshot(control, "failed");
          this.runTasks.follow(control.runId, Promise.reject(error));
        }
        throw error;
      }
      control.queueCommitPending = false;
      await this.drainRunQueue();
      return true;
    }
    this.launchRun(session, control);
    return false;
  }

  private async recoverRuns(candidates: Array<{ sessionId: string; runId: string; text: string; origin: IntentOrigin; createdAt: number }>): Promise<void> {
    for (const candidate of candidates) {
      const session = this.catalog.get(candidate.sessionId);
      if (!session || this.runSnapshots.has(candidate.runId)) continue;
      const control: RunControl = {
        runId: candidate.runId,
        controller: new AbortController(),
        origin: candidate.origin,
        text: candidate.text,
        status: "recovering",
        createdAt: candidate.createdAt,
        recovery: true,
      };
      this.registerRun(session, control);
      await this.startOrQueueRun(session, control);
    }
  }

  private async drainRunQueue(): Promise<void> {
    while (this.pendingRuns.length > 0) {
      const index = this.pendingRuns.findIndex((candidate) => {
        const engineId = this.runSnapshots.get(candidate.runId)?.engineId;
        return !candidate.queueCommitPending && engineId !== undefined && this.activeRunCount(engineId) < this.maxConcurrentRuns;
      });
      if (index < 0) return;
      const [control] = this.pendingRuns.splice(index, 1);
      if (!control || control.status === "cancelled") continue;
      const sessionId = this.runSnapshots.get(control.runId)?.sessionId;
      const session = sessionId ? this.catalog.get(sessionId) : undefined;
      if (!session) {
        control.status = "failed";
        this.updateRunSnapshot(control, "failed");
        this.runs.delete(control.runId);
        if (sessionId) this.removeSessionRun(sessionId, control.runId);
        this.runTasks.follow(control.runId, Promise.reject(new Error("排队任务的会话已不可用")));
        continue;
      }
      this.launchRun(session, control);
    }
  }

  private activeRunCount(engineId?: AgentEngineId): number {
    return [...this.runs.values()].filter((run) => run.status === "running"
      && (!engineId || this.runSnapshots.get(run.runId)?.engineId === engineId)).length;
  }

  private pendingRunCount(engineId: AgentEngineId): number {
    return this.pendingRuns.filter((run) => this.runSnapshots.get(run.runId)?.engineId === engineId).length;
  }

  private activeRunIdsForSession(sessionId: string): string[] {
    return [...(this.sessionRuns.get(sessionId) ?? [])]
      .filter((runId) => this.runs.has(runId));
  }

  private hasSessionRuns(sessionId: string): boolean {
    return this.activeRunIdsForSession(sessionId).length > 0
      || this.pendingRuns.some((run) => this.runSnapshots.get(run.runId)?.sessionId === sessionId);
  }

  private removeSessionRun(sessionId: string, runId: string): void {
    const ids = this.sessionRuns.get(sessionId);
    if (!ids) return;
    ids.delete(runId);
    if (ids.size === 0) this.sessionRuns.delete(sessionId);
  }

  private updateRunSnapshot(control: RunControl, status: RunStatus, queuedReason?: RunSnapshot["queuedReason"]): void {
    const current = this.runSnapshots.get(control.runId);
    if (!current) return;
    this.runSnapshots.set(control.runId, {
      ...current,
      status,
      updatedAt: this.now(),
      ...(queuedReason ? { queuedReason } : {}),
      ...(queuedReason === undefined && status !== "queued" ? { queuedReason: undefined } : {}),
      ...(control.providerSnapshot ? { providerSnapshot: cloneOptionalJson(control.providerSnapshot) } : {}),
      ...(control.frozenContext ? { compositionRevision: control.frozenContext.composition.revision } : {}),
      ...(control.routing ? { routing: cloneOptionalJson(control.routing) } : {}),
      ...(control.providerAttempt ? { providerAttempt: cloneOptionalJson(control.providerAttempt) } : {}),
    });
    this.steering.markRun(control.runId, status);
  }

  private async recordRun(session: SessionSnapshot, type: RuntimeEventType, payload: unknown, runId: string): Promise<void> {
    if (type === "run.checkpoint") {
      const current = this.runSnapshots.get(runId);
      const checkpointPayload = payload as {
        phase?: NonNullable<RunSnapshot["checkpoint"]>["phase"];
        status?: NonNullable<RunSnapshot["checkpoint"]>["status"];
      };
      if (current && checkpointPayload.phase && checkpointPayload.status) {
        this.runSnapshots.set(runId, {
          ...current,
          checkpoint: { phase: checkpointPayload.phase, status: checkpointPayload.status, updatedAt: this.now() },
          updatedAt: this.now(),
        });
      }
    }
    await this.record(session, type, attachRunId(payload, runId));
  }

  private async recordTurnUsage(session: SessionSnapshot, runId: string, force = false): Promise<void> {
    const engineId = sessionAgentEngine(session.engineId);
    const record = this.options.tokenLedger.getRun(engineId, runId);
    if (!record) return;
    const signature = JSON.stringify({ usage: record.usage, status: record.status });
    const previous = this.turnUsageProjection.get(runId);
    const now = this.now();
    if (previous?.signature === signature) return;
    if (!force && previous && now - previous.projectedAt < 120) return;
    this.turnUsageProjection.set(runId, { signature, projectedAt: now });
    await this.recordRun(session, "turn.usage.updated", {
      runId,
      usage: cloneOptionalJson(record.usage),
      status: record.status,
      source: record.usage.source,
      updatedAt: record.updatedAt,
    }, runId);
    if (force) this.turnUsageProjection.delete(runId);
  }

  private async advanceContextProfile(session: SessionSnapshot, patch: Partial<SessionSnapshot>): Promise<void> {
    const cachePlan = { ...session.cachePlan, profileGeneration: session.cachePlan.profileGeneration + 1 };
    await this.record(session, "session.updated", { ...patch, cachePlan });
  }

  private async canonicalizeProjectRoot(path: string): Promise<string> {
    if (!this.options.projectFilesystem) throw new Error("项目文件系统尚未配置；当前会话未改变。");
    return this.options.projectFilesystem.canonicalizeProjectRoot(path);
  }

  private async loadProjectInstructions(session: SessionSnapshot, workingDirectory = session.workingDirectory): Promise<ProjectInstructionSnapshot> {
    return loadSessionProjectInstructions({
      session,
      workingDirectory,
      instructionLoader: this.options.instructionLoader,
      now: this.now,
      record: (target, type, payload) => this.record(target, type, payload),
    });
  }

  private async record(session: SessionSnapshot, type: RuntimeEventType, payload: unknown): Promise<void> {
    if (this.pendingEnds.size) await this.repairSessionEnds(session.id);
    const event = this.journal.event(session, type, payload);
    await this.withConfirmedCatalog(async () => {
      if (this.catalog.get(session.id) !== session) throw new Error("会话已删除。");
      this.projectReceipt(session, await this.journal.commit(session, event));
      this.publish();
    });
  }

  private projectReceipt(session: SessionSnapshot, receipt: RuntimeCommitReceipt): void {
    if (applyRuntimeReceipt(session, receipt)) {
      for (const listener of this.eventListeners) this.notifyObserver("event", listener, cloneOptionalJson(receipt.event));
    }
  }

  private async recordSteeringReceipt(receipt: SteeringReceipt): Promise<void> {
    const sessionId = this.runSnapshots.get(receipt.runId)?.sessionId;
    const session = sessionId ? this.catalog.get(sessionId) : undefined;
    if (!session) return;
    await this.recordRun(session, "steering.updated", { receipt }, receipt.runId);
  }

  private async dispatchLifecycle(
    session: SessionSnapshot,
    runId: string,
    phase: LifecyclePhase,
    payload: unknown,
  ): Promise<void> {
    const result = await this.lifecycle.dispatch(phase, { runId, sessionId: session.id, payload });
    if (result.failures.length > 0) {
      await this.recordRun(session, "lifecycle.failed", { phase, failures: result.failures }, runId);
    }
    if (result.decision === "reject") {
      await this.recordRun(session, "lifecycle.rejected", { phase, reason: result.reason }, runId);
    }
  }

  private async executeCodeSubcall(
    input: CodeSubcallInput,
    base: { provider: ReturnType<ProviderRegistry["get"]> } & Pick<ToolExecutionContext, "taskDirectory" | "projectRoot" | "workspaceId" | "commitRequested" | "providerSnapshot" | "extensionSnapshot" | "frozenRunContext">,
  ): Promise<CodeSubcallResult> {
    if (input.toolName === "run_code") return { text: "Code Mode 不允许嵌套 run_code。", isError: true };
    const session = this.catalog.get(input.sessionId);
    const providerSnapshot = base.providerSnapshot;
    const frozenTools = [...(base.frozenRunContext?.toolDescriptors ?? providerSnapshot?.tools ?? [])];
    if (!session || !providerSnapshot?.cachePlan || !providerSnapshot.contextProfile) {
      return { text: `Code Mode 未获得本次运行冻结的 Provider 上下文；工具 ${input.toolName} 已安全拒绝。`, isError: true };
    }
    const call: ProviderToolCallItem = {
      type: "tool-call",
      callId: input.callId,
      parentCallId: input.parentCallId,
      name: input.toolName,
      arguments: cloneOptionalJson(input.input),
      argumentsText: JSON.stringify(input.input),
      protocolItemId: input.callId,
    };
    const result = await dispatchToolCall(call, {
      request: {
        sessionId: input.sessionId,
        runId: input.runId,
        profileId: providerSnapshot.profileId,
        selectedModel: providerSnapshot.modelId,
        permissionMode: providerSnapshot.permissionMode ?? "ask",
        history: [],
        tools: cloneOptionalJson(frozenTools),
        cachePlan: cloneOptionalJson(providerSnapshot.cachePlan),
        contextProfile: cloneOptionalJson(providerSnapshot.contextProfile),
        reasoning: providerSnapshot.reasoning,
        frozenRunContext: base.frozenRunContext,
      },
      toolRegistry: this.toolRegistry,
      provider: base.provider,
      taskDirectory: base.taskDirectory,
      projectRoot: base.projectRoot,
      authorizationProjectRoot: base.projectRoot,
      workspaceId: base.workspaceId,
      commitRequested: base.commitRequested,
      extensionSnapshot: base.extensionSnapshot,
      frozenRunContext: base.frozenRunContext,
      codeSubcallInvoker: (nested) => this.executeCodeSubcall(nested, base),
      signal: input.signal,
      now: this.now,
      lifecycle: this.lifecycle,
      permissionPolicy: this.permissionPolicy,
      resourceCoordinator: this.resourceCoordinator,
      artifactService: this.options.artifactService,
      runId: input.runId,
      emit: async (type, payload) => {
        await this.recordRun(session, type, payload, input.runId);
      },
    }, frozenTools);
    return {
      text: result.content,
      isError: result.isError,
    };
  }

  private async confirmCatalog(): Promise<void> {
    const confirmed = await this.catalog.confirmChanges(this.options.persistence);
    if (confirmed) {
      this.catalog = confirmed;
      this.publish();
    }
  }

  private withConfirmedCatalog<T>(write: () => Promise<T>): Promise<T> {
    return this.persistenceWrites.run(async () => {
      if (this.catalog.confirmationPending) await this.confirmCatalog();
      return write();
    });
  }

  private async editCatalog<T>(edit: (draft: SessionCatalog) => T, markSelectedRead = false): Promise<T> {
    const store = this.options.persistence;
    for (;;) {
      const attempt = await this.withConfirmedCatalog(async (): Promise<{value: T} | {repair: string[]}> => {
        const draft = this.catalog.fork();
        const result = edit(draft);
        const selected = markSelectedRead && result ? draft.get(draft.getActiveSessionId()) : undefined;
        const change = draft.changesFrom(this.catalog);
        if (!selected?.unread && !change.added.length && !change.removed.length
            && change.activeSessionId === this.catalog.getActiveSessionId()) return {value: result};

        const repair = [...this.pendingEnds].filter(([, end]) => {
          const owner = end.terminal.sessionId;
          return !store.commitCatalog || change.removed.includes(owner) || (selected?.unread && selected.id === owner);
        }).map(([id]) => id);
        if (repair.length) return {repair};

        if (selected?.unread) {
          const event = this.journal.event(selected, "session.updated", { unread: false });
          const receipt = await this.journal.commit(selected, event, draft);
          this.catalog = draft;
          this.projectReceipt(selected, receipt);
        } else {
          await this.catalog.saveDraft(store, draft, change);
          this.catalog = draft;
        }
        this.publish();
        return {value: result};
      });
      if ("value" in attempt) return attempt.value;
      // Completion callbacks can themselves use this writer.
      for (const runId of attempt.repair) await this.repairRunEnd(runId);
    }
  }

  private notifyObserver<Args extends unknown[]>(channel: ObserverChannel, listener: (...args: Args) => unknown, ...args: Args): void {
    try {
      const result = listener(...args);
      if (result instanceof Promise) void result.catch(() => this.warnObserver(channel, listener));
    } catch {
      this.warnObserver(channel, listener);
    }
  }

  private warnObserver(channel: ObserverChannel, listener: object): void {
    if (this.warnedObservers.has(listener)) return;
    this.warnedObservers.add(listener);
    try {
      if (this.options.reportObserverFailure) {
        this.options.reportObserverFailure(channel);
        return;
      }
    } catch { /* The diagnostic sink must not alter the committed event. */ }
    console.warn(`Viniper runtime observer failed (${channel})`);
  }

  private publish(): void {
    for (const listener of this.changeListeners) this.notifyObserver("change", listener);
    if (this.listeners.size === 0) return;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) this.notifyObserver("snapshot", listener, snapshot);
  }
}

function attachRunId(payload: unknown, runId: string): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  return { ...(payload as Record<string, unknown>), runId };
}
