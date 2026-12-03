"use strict";

// Host-owned bridge for the native Viniper Chat page. The renderer only sees
// projected runtime events; the copied Harness application owns persistence,
// provider selection, tools, permissions, usage and cancellation.
const fsp = require("node:fs/promises");
const path = require("node:path");
const readline = require("node:readline");
const { once } = require("node:events");

const { acquireDataRootLease } = require("./harness-runtime/dist/src/platform/persistence/data-root-lease.js");
const { ScheduleEditConflict, scheduleSubmissionId } = require("./harness-runtime/dist/src/features/scheduler/scheduler-service.js");
const { SerialOperations } = require("./harness-runtime/dist/src/core/serial-operations.js");
const scheduleAdmissions = new SerialOperations();
const { NativeSessionBindings } = require("./harness-runtime/dist/src/platform/runtime-host/native-session-bindings.js");
const { NativeSessionDirectory } = require("./harness-runtime/dist/src/platform/runtime-host/native-session-directory.js");
const { PendingOperations } = require("./harness-runtime/dist/src/platform/runtime-host/pending-operations.js");
const { createHarnessApplication } = require("./harness-runtime/dist/src/platform/bootstrap/create-harness-application.js");
const { PROVIDER_PROFILES } = require("./harness-runtime/dist/src/features/providers/profiles/index.js");
const { isConversationOnlyTurn } = require("./harness-runtime/dist/src/features/runs/current-turn-tools.js");
const { loadLocalAgentPolicy } = require("./harness-runtime/dist/src/platform/runtime-host/local-deployment.js");
const {
  normalizeRawAnthropicEndpoint,
  normalizeProviderModel,
} = require("./harness_provider_boundary.js");
const { projectRunUsage, usageProjectionSignature } = require("./harness_usage_projection.js");

const runtimeRoot = path.resolve(process.env.VINIPER_HARNESS_DATA_ROOT || path.join(__dirname, "data", "harness-runtime"));
// Built-in plugins/skills live beside this bridge under harness-runtime.  The
// old __dirname root made packaged generic-Agent runs silently miss them.
const bundledAssetsRoot = path.join(__dirname, "harness-runtime");
const assetsRoot = path.resolve(process.env.VINIPER_HARNESS_ASSETS_ROOT || bundledAssetsRoot);
// Formal launches must be able to reach a configured remote Provider, just as
// the Harness desktop bootstrap does.  The isolated Demo fixture is the one
// intentional offline mode; an explicit `0` remains available for local
// diagnostics without making the normal launcher depend on an env setter.
const demoFixtureEnabled = process.env.VINIPER_DEMO_FIXTURE === "pending-tool";
const allowExternalNetwork = !demoFixtureEnabled && process.env.VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK !== "0";
const reviewProviderLimit = (() => {
  const raw = process.env.VINIPER_HARNESS_REVIEW_PROVIDER_LIMIT;
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 6) {
    throw new Error("VINIPER_HARNESS_REVIEW_PROVIDER_LIMIT must be an integer from 1 to 6");
  }
  return parsed;
})();
const bindings = new NativeSessionBindings(runtimeRoot);
const writeLine = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

async function writeControlReply(command, reply) {
  const json = JSON.stringify(reply);
  const chunkSize = 384 * 1024;
  if (command.response_chunks !== true || Buffer.byteLength(json) <= chunkSize) {
    process.stdout.write(json + "\n");
    return;
  }
  const bytes = Buffer.from(json);
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    const writable = writeLine({type:"control.chunk", request_id:reply.request_id, offset,
      final:end === bytes.length, content:bytes.toString("base64", offset, end)});
    if (!writable) await once(process.stdout, "drain");
  }
}

class HostSecretVault {
  constructor() { this.values = new Map(); }
  isEncryptionAvailable() { return true; }
  async setSecret(id, value) {
    const normalized = String(value || "");
    if (!normalized) throw new Error("empty host secret");
    if (this.values.get(String(id)) === normalized) return "unchanged";
    this.values.set(String(id), normalized);
  }
  async readSecret(id) { return this.values.get(String(id)) || null; }
  async deleteSecret(id) { this.values.delete(String(id)); }
  async isConfigured(id) { return this.values.has(String(id)); }
}

const secretVault = new HostSecretVault();
let runtime;
let services;
let application;
const activeRuns = new Map();
let directory;


function knownSecrets(value) {
  const normalized = String(value || "");
  return normalized ? [normalized] : [];
}

function isInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isManagedWorkdir(workdir) {
  return isInside(runtimeRoot, workdir) || isInside(assetsRoot, workdir);
}

function sanitize(value, secrets = []) {
  if (Array.isArray(value)) return value.map((item) => sanitize(item, secrets));
  if (typeof value === "string") {
    return secrets.reduce((text, secret) => secret ? text.split(secret).join("[REDACTED]") : text, value);
  }
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (/token|secret|credential|api[-_]?key|authorization|cookie|header/i.test(key)) continue;
    result[key] = sanitize(item, secrets);
  }
  return result;
}

function profileFor(providerId) {
  const normalized = String(providerId || "").trim().toLowerCase();
  if (normalized.startsWith("service:") || normalized === "deepseek") {
    const id = normalized.replace(/^service:/, "");
    return PROVIDER_PROFILES.find(profile => profile.id === id) || null;
  }
  return null;
}

function requestedModel(request, profileId) {
  const raw = String(request.model || "").trim();
  if (raw) return normalizeProviderModel(raw);
  if (["deepseek", "anthropic"].includes(profileId)) return require("./model-capabilities.json").default_deepseek_model;
  return "demo-default";
}

async function configureProvider(request) {
  const fixtureEnabled = process.env.VINIPER_DEMO_FIXTURE === "pending-tool";
  const requestedProvider = String(request.provider_id || "").trim().toLowerCase();
  if (fixtureEnabled || requestedProvider === "demo") {
    return { providerId: "demo", model: "demo-default", endpoint: "", secret: "" };
  }

  const baseUrl = String(request.base_url || "").trim();
  const localPolicy = loadLocalAgentPolicy(baseUrl);
  const requestedProfile = profileFor(requestedProvider);
  if (requestedProvider.startsWith("service:") && (!requestedProfile || requestedProfile.endpoint.defaultUrl !== baseUrl)) {
    throw new Error("模型服务与已注册端点不匹配");
  }
  // The existing DeepSeek gateway is Anthropic-compatible when its configured
  // endpoint is /anthropic; use the matching real profile instead of sending
  // an OpenAI payload to that endpoint.
  const profileId = localPolicy ? "openai-compatible" : requestedProvider === "deepseek" && /\/anthropic(?:\/|$)/iu.test(baseUrl)
    ? "anthropic"
    : (requestedProfile ? requestedProfile.id : "openai-compatible");
  const endpoint = localPolicy ? `${localPolicy.endpoint}/chat/completions` : profileId === "anthropic"
    ? normalizeRawAnthropicEndpoint(baseUrl)
    : baseUrl;
  const model = requestedModel(request, profileId);
  const secret = String(request.host_secret_value || "");
  const prepared = await application.prepareHostRoute(profileId, model, {
    ...(endpoint ? { endpoint } : {}),
    ...(localPolicy?.model === model ? { capabilities: { stream: true, tools: true, reasoning: true, usage: true, cache: false } } : {}),
  }, secret);
  return { providerId: profileId, model, endpoint, secret, prepared };
}

async function unavailableProjectReason(workdir) {
  const info = await fsp.stat(String(workdir || "")).catch(() => null);
  return info?.isDirectory() ? "" : "项目目录不存在或不可访问，请重新选择目录；历史会话仍保留。";
}

async function ensureCollaborationSessions(rows) {
  const ensured = [];
  for (const row of rows) {
    const nativeId = String(row?.native_session_id || row?.session_id || "");
    const result = await bindings.edit(nativeId, async () => {
      // Catalog reads keep the provider and permissions of an already mapped session.
      await runtime.confirmSessionDirectory();
      const session = directory.route(nativeId);
      if (session) return { native_session_id: nativeId, harness_session_id: session.id };
      const reason = await unavailableProjectReason(row?.workdir);
      if (reason) return { native_session_id:nativeId, state:"unavailable", reason };
      const provider = await configureProvider(row);
      const created = await configureMappedSession(nativeId, row, provider, false);
      return { native_session_id: nativeId, harness_session_id: created.id };
    });
    ensured.push(result);
  }
  return ensured;
}

async function configureMappedSession(nativeId, request, provider, setActive) {
  await runtime.confirmSessionDirectory();
  let session = directory.route(nativeId, true);
  const workdir = String(request.workdir || process.cwd());
  const managed = isManagedWorkdir(workdir);
  if (!session) {
    const reservedId = await bindings.reserve(nativeId);
    session = managed
      ? await runtime.createSession(workdir, undefined, "viniper", reservedId)
      : await runtime.createProjectSession(workdir, "cli-explicit", "viniper", reservedId);
  } else if (!managed) {
    session = await runtime.enableProjectAccess(session.id, workdir, "cli-explicit");
  } else if (managed && session.projectAccess?.enabled === true) {
    throw new Error("受管应用目录不能替换当前项目工作区；Harness session owner 未改变");
  }
  const permissionMode = String(request.permission_mode || "auto");
  if (!await runtime.setProviderModel(session.id, provider.providerId, provider.model, provider.prepared)) {
    throw new Error(`Harness provider/model unavailable: ${provider.providerId}/${provider.model}`);
  }
  await runtime.setPermissionMode(session.id, permissionMode);
  if (request.reasoning != null && !await runtime.setReasoning(session.id, String(request.reasoning))) {
    throw new Error("Harness reasoning selection unavailable");
  }
  const accessSelection = permissionMode === "review" && session.projectAccess?.enabled === true
    ? "project-run"
    : "standard";
  if (!await runtime.setPermissionAccess(session.id, accessSelection)) {
    throw new Error(`Harness permission access unavailable: ${accessSelection}`);
  }
  if (setActive) await runtime.setActiveSession(session.id);
  await bindings.confirm(nativeId, {
    harnessSessionId: session.id,
    providerId: provider.providerId,
    model: provider.model,
    agent: String(request.agent || "viniper"),
  });
  return runtime.getSessionRoute(session.id) || session;
}

function observeRun(sessionId, nativeSessionId, seenEvents, secrets) {
  let resolveTerminal;
  const terminal = new Promise(resolve => { resolveTerminal = resolve; });
  let closed = false;
  let lastUsageSignature = "";
  let lastUsageEmitAt = 0;
  let pendingUsage = null;
  const emitUsage = (projected, force = false) => {
    if (!projected) return;
    const signature = usageProjectionSignature(projected);
    if (signature === lastUsageSignature) { pendingUsage = null; return; }
    const now = Date.now();
    if (!force && now - lastUsageEmitAt < 250) {
      pendingUsage = projected;
      return;
    }
    lastUsageSignature = signature;
    lastUsageEmitAt = now;
    pendingUsage = null;
    writeLine({ ...projected, native_session_id: nativeSessionId });
  };
  const finish = (event) => {
    if (closed) return;
    const runId = event.runId || event.payload?.runId;
    const record = runId && application.services.telemetry.getRun(event.engineId || "viniper", runId);
    emitUsage(projectRunUsage(record) || pendingUsage, true);
    closed = true;
    resolveTerminal(event);
  };
  let runId;
  const beforeAdmission = [];
  function project(event) {
    if (event.turnId !== runId || closed) return;
    seenEvents.count += 1;
    writeLine({ type: "runtime.event", native_session_id: nativeSessionId, event: sanitize(event, secrets) });
    if (["run.completed", "run.failed", "run.cancelled"].includes(String(event.type || ""))) finish(event);
    else if (event.type === "turn.usage.updated") {
      const { runId, status, usage } = event.payload;
      emitUsage(projectRunUsage({ runId, sessionId, status, usage }), status === "reconciled" || status === "unreconciled");
    }
  }
  const unsubscribe = runtime.subscribeEvents(event => {
    if (event.sessionId !== sessionId || !event.turnId || closed) return;
    if (runId) project(event);
    else beforeAdmission.push(event);
  });
  return {
    terminal, unsubscribe,
    bind(acceptedRunId) {
      runId = acceptedRunId;
      for (const event of beforeAdmission) project(event);
      beforeAdmission.length = 0;
    },
  };
}

let loopbackConnection;
async function ensureLoopbackMcp(endpoint) {
  const id = "workstation-loopback";
  const extensions = application.services.extensionManager;
  if (!endpoint || !extensions) return null;
  const find = () => extensions.snapshot().mcpConnections.find(item => item.id === id);
  const existing = find();
  if (existing?.endpoint === endpoint && existing.connected) return existing;
  if (!loopbackConnection) {
    loopbackConnection = (async () => {
      if (existing?.endpoint !== endpoint) await extensions.configureMcp({id, endpoint});
      await extensions.connectMcp(id);
      return find();
    })().finally(() => { loopbackConnection = null; });
  }
  return loopbackConnection;
}

async function connectDesktopMcp() {
  const port = Number(process.env.VINIPER_UI_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  try { await ensureLoopbackMcp(`http://127.0.0.1:${port}/api/harness/mcp`); }
  catch { process.stderr.write("Viniper loopback MCP unavailable\n"); }
}

async function run(request) {
  const nativeSessionId = String(request.native_session_id || "");
  if (activeRuns.has(nativeSessionId)) throw new Error("Harness Application Port already owns this session run");
  const owned = { harnessSessionId: "", runId: "", cancelRequested: false };
  activeRuns.set(nativeSessionId, owned);
  let observation;
  try {
    await connectDesktopMcp();
    if (owned.cancelRequested) {
      writeLine({
        type: "runtime.completed",
        engine: "harness-runtime",
        contract: "harness-application-port.v2",
        session_id: "",
        native_session_id: nativeSessionId,
        status: "run.cancelled",
        accepted: true,
        queued: false,
        event_count: 0,
      });
      return;
    }
    const provider = await configureProvider(request);
    if (provider.providerId !== "demo" && !provider.prepared) throw new Error("本次选定的模型服务尚未配置完成。");
    const secrets = knownSecrets(provider.secret);
    const session = await bindings.edit(nativeSessionId, () => configureMappedSession(nativeSessionId, request, provider, true));
    owned.harnessSessionId = session.id;
    writeLine({
      type: "runtime.started",
      usage_channel: "runtime.usage",
      engine: "harness-runtime",
      contract: "harness-application-port.v2",
      session_id: session.id,
      native_session_id: nativeSessionId,
      provider_id: provider.providerId,
      model: provider.model,
    });
    if (owned.cancelRequested) {
      writeLine({
        type: "runtime.completed",
        engine: "harness-runtime",
        contract: "harness-application-port.v2",
        session_id: session.id,
        native_session_id: nativeSessionId,
        status: "run.cancelled",
        accepted: true,
        queued: false,
        event_count: runtime.getSessionRoute(session.id)?.eventCount || 0,
      });
      return;
    }
    const seenEvents = { count: session.eventCount || 0 };
    observation = observeRun(session.id, nativeSessionId, seenEvents, secrets);
    const result = await runtime.send({
      sessionId: session.id,
      text: String(request.prompt || ""),
      userText: request.user_text == null ? undefined : String(request.user_text),
      documentContext: typeof request.document_context === "string" ? request.document_context : undefined,
      hostInstructions: typeof request.host_instructions === "string" ? request.host_instructions : undefined,
      selectedModel: session.selectedModel,
      permissionMode: session.permissionMode,
      origin: { kind: "user" },
      roomTranscript: request.room_transcript === true,
      roomHistory: request.room_transcript && Array.isArray(request.room_history) ? request.room_history : undefined,
      memoryEnabled: request.memory_enabled !== false,
      planning: request.planning === true,
    }, provider.prepared);
    if (!result.accepted) throw new Error(`Harness run rejected: ${result.reason || "unknown"}`);
    if (!result.runId) throw new Error("Harness did not identify the accepted run");
    owned.runId = result.runId;
    observation.bind(owned.runId);
    if (owned.cancelRequested) await runtime.cancelRun(owned.runId);
    const [terminalEvent] = await Promise.all([observation.terminal, runtime.flushRunPersistence(owned.runId)]);
    writeLine({
      type: "runtime.completed",
      engine: "harness-runtime",
      contract: "harness-application-port.v2",
      session_id: session.id,
      native_session_id: nativeSessionId,
      status: String(terminalEvent?.type || "run.completed"),
      accepted: true,
      queued: Boolean(result.queued),
      event_count: runtime.getSessionRoute(session.id)?.eventCount || 0,
    });
  } finally {
    observation?.unsubscribe();
    activeRuns.delete(nativeSessionId);
  }
}

function visibleNativeSessionSet(command) {
  return Array.isArray(command?.visible_native_session_ids)
    ? new Set(command.visible_native_session_ids.map((item) => String(item || "")).filter(Boolean))
    : null;
}

function requireVisibleNativeSessions(command, ...nativeSessionIds) {
  const visible = visibleNativeSessionSet(command);
  if (!visible) return;
  for (const nativeSessionId of nativeSessionIds.filter(Boolean)) {
    if (!visible.has(String(nativeSessionId))) throw new Error("collaboration target is not a current Viniper Shell session");
  }
}

function publicCollaborationSnapshot(visibleNativeSessionIds) {
  const visible = Array.isArray(visibleNativeSessionIds)
    ? new Set(visibleNativeSessionIds.map((item) => String(item || "")).filter(Boolean))
    : null;
  const mapped = directory.visibleRoutes(visible).map(({nativeId, session}) => ({
    native_session_id:nativeId, harness_session_id:session.id,
    name:session.title || nativeId, state:session.status || "idle",
  }));
  const nativeByHarness = new Map(mapped.map((item) => [item.harness_session_id, item.native_session_id]));
  const subagentSnapshot = services?.subagentService?.snapshot?.() || {};
  const subagents = [...(subagentSnapshot.active || []), ...(subagentSnapshot.recent || [])]
    .flatMap((item) => {
      const parent = nativeByHarness.get(String(item.parentSessionId || ""));
      const target = nativeByHarness.get(String(item.targetSessionId || ""));
      if (!parent || !target) return [];
      return [{
        id: String(item.id || ""), status: String(item.status || ""),
        parent_session_id: parent, target_session_id: target,
        run_id: String(item.runId || ""), output: String(item.output || ""), error: String(item.error || ""),
        created_at: Number(item.createdAt || 0), updated_at: Number(item.updatedAt || 0),
      }];
    });
  const coordination = application?.services?.coordination?.snapshot?.() || {};
  const envelopes = (coordination.envelopes || []).flatMap((item) => {
    const source = nativeByHarness.get(String(item.sourceSessionId || ""));
    const target = nativeByHarness.get(String(item.targetSessionId || ""));
    if (!source || !target) return [];
    return [{
      id: String(item.id || ""), revision: Number(item.revision || 0),
      source_session_id: source, target_session_id: target,
      type: String(item.type || "message"), status: String(item.status || "delivered"),
      body: String(item.body || ""), correlation_id: String(item.correlationId || ""),
      delegation_id: String(item.delegationId || ""), created_at: Number(item.createdAt || 0), updated_at: Number(item.updatedAt || 0),
    }];
  });
  const waits = (coordination.waits || []).flatMap((item) => {
    const sessionId = nativeByHarness.get(String(item.sessionId || ""));
    if (!sessionId) return [];
    return [{ id: String(item.id || ""), session_id: sessionId, from_session_id: nativeByHarness.get(String(item.fromSessionId || "")) || "", envelope_type: String(item.envelopeType || ""), correlation_id: String(item.correlationId || ""), created_at: Number(item.createdAt || 0), timeout_at: Number(item.timeoutAt || 0) }];
  });
  return { sessions: mapped, envelopes, waits, subagents };
}

function publicHarnessSnapshot() {
  // Build the management projection from the individual host services rather
  // than cloning the complete application snapshot.  The complete runtime
  // snapshot includes every persisted session/event and can be very large on
  // a long-lived install; capability panels must remain responsive and must
  // never stream that session history into the renderer.
  const host = application?.services || services || {};
  // Keep the renderer on a host-owned, redacted projection.  In particular,
  // provider settings expose state/endpoint/model metadata only; credential
  // values and secret storage internals never cross this bridge.
  const managedExtensions = host.extensionManager?.snapshot?.() || {};
  return sanitize({
    provider_catalog: host.providerSettings?.catalogSnapshot?.() || {},
    provider_settings: host.providerSettings?.snapshot?.() || {},
    local_models: host.localModels?.snapshot?.() || {},
    extensions: {
      ...managedExtensions,
      skills: host.skills?.list?.() || [],
      plugins: host.plugins?.list?.() || [],
    },
    project_indexes: host.projectIndex ? [publicProjectIndexSnapshot(host.projectIndex.snapshot())] : [],
    lsp: host.lspService?.snapshot?.() || {},
    workflows: host.workflowService?.snapshot?.() || {},
    subagents: host.subagentService?.snapshot?.() || {},
    coordination: host.coordination?.snapshot?.() || {},
    composition: host.compositionService?.centerSnapshot?.("desktop") || {},
    diagnostics: host.diagnostics?.snapshot?.(100) || {},
    artifacts: host.artifacts?.snapshot?.() || {},
    reviews: host.reviewService?.list?.() || [],
    permissions: application?.services?.runtime?.pendingToolApprovals
      ? { pending: application.services.runtime.pendingToolApprovals() }
      : { pending: [] },
  });
}

function publicSessionMessage(message) {
  if (!message || typeof message !== "object") return null;
  const text = typeof message.text === "string"
    ? message.text
    : (typeof message.content === "string" ? message.content : "");
  const role = String(message.role || "").toLowerCase();
  if (!text && !["user", "assistant", "system"].includes(role)) return null;
  const result = {
    id: String(message.id || ""),
    role: ["user", "assistant", "system"].includes(role) ? role : "assistant",
    content: text,
    createdAt: Number(message.createdAt || 0) || 0,
    status: String(message.status || "completed"),
  };
  if (Array.isArray(message.attachments)) {
    result.attachments = message.attachments.map((item) => {
      if (!item || typeof item !== "object") return null;
      return {
        id: String(item.id || ""),
        name: String(item.name || item.fileName || ""),
        path: String(item.path || item.relativePath || ""),
        mime: String(item.mime || item.mimeType || ""),
        size: Number(item.size || 0) || 0,
      };
    }).filter((item) => item && (item.id || item.name || item.path));
  }
  if (Array.isArray(message.artifacts) || Array.isArray(message.fileReferences)) {
    const references = [...(message.artifacts || []), ...(message.fileReferences || [])]
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        return {
          id: String(item.id || ""),
          name: String(item.name || item.fileName || ""),
          path: String(item.path || item.relativePath || ""),
          type: String(item.type || ""),
          size: Number(item.size || 0) || 0,
        };
      }).filter((item) => item && (item.id || item.name || item.path));
    if (references.length) result.fileReferences = references;
  }
  return result;
}

function publicSessionProjection(session, messages) {
  return {
    id: String(session.id || ""),
    title: String(session.title || ""),
    workingDirectory: String(session.workingDirectory || ""),
    engineId: String(session.engineId || ""),
    selectedModel: String(session.selectedModel || ""),
    selectedProviderId: String(session.selectedProviderId || ""),
    permissionMode: String(session.permissionMode || ""),
    status: String(session.status || "idle"),
    unread: Boolean(session.unread),
    pinned: Boolean(session.pinned),
    createdAt: Number(session.createdAt || 0) || 0,
    updatedAt: Number(session.updatedAt || 0) || 0,
    ...(messages ? { messages: messages.map(publicSessionMessage).filter(Boolean) } : {}),
  };
}

function publicSessionSnapshot(command) {
  const requested = command.session_ids;
  if (requested !== undefined && (!Array.isArray(requested) || !requested.every(id => typeof id === "string"))) {
    throw new Error("session_ids must be an array of session IDs");
  }
  const routes = requested === undefined ? runtime.listSessionRoutes()
    : [...new Set(requested)].map(id => runtime.getSessionRoute(id)).filter(Boolean);
  // Native shell conversations already own their visible history.
  const mapped = new Set(bindings.entries().map(([, binding]) => binding.harnessSessionId));
  return {
    sessions: routes.filter(route => !mapped.has(route.id)).map(route =>
      publicSessionProjection(route, command.metadata_only === true ? undefined : runtime.getSessionMessages(route.id))),
  };
}

function publicProjectIndexSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return { explicit: false, status: "unavailable", records: [] };
  return {
    ...snapshot,
    records: (snapshot.records || []).map((record) => ({
      path: String(record?.path || ""),
      modifiedAt: Number(record?.modifiedAt || 0),
      sizeBytes: Buffer.byteLength(String(record?.text || ""), "utf8"),
      symbols: Array.isArray(record?.symbols) ? record.symbols.map(String) : [],
      stale: Boolean(record?.stale),
    })),
  };
}

async function handleHarnessOperation(command) {
  const target = String(command.target || "").trim();
  const args = command.args && typeof command.args === "object" ? command.args : {};
  const index = services?.projectIndexService;
  if (target === "terminal.output") {
    const session = directory.route(String(args.native_session_id || ""));
    if (!session) throw new Error("输出需要所属的 Viniper 会话");
    const executionId = String(args.execution_id || "");
    const owner = runtime.getSession(session.id)?.activities.find(item => item.presentation?.kind === "terminal-run" && item.presentation.executionId === executionId);
    if (!owner?.runId) throw new Error("此输出不属于当前会话");
    const result = await services.terminalService.outputForSession({
      executionId, stream: String(args.stream || "stdout"), offset: Number(args.offset || 0), maxBytes: 65536,
    }, session.id, { runId: owner.runId, status: owner.presentation.status });
    return sanitize(result, [String(args.host_secret_value || "")]);
  }
  if (target === "session.cleanup-artifacts") {
    const nativeSessionId = String(args.native_session_id || "");
    const runIds = Array.isArray(args.run_ids) ? args.run_ids.map((value) => String(value || "")).filter(Boolean) : [];
    const harnessSessionId = String(args.harness_session_id || args.session_id || "");
    const mapped = nativeSessionId ? directory.route(nativeSessionId) : null;
    if (mapped && typeof application?.cleanupSessionArtifacts === "function") {
      return await application.cleanupSessionArtifacts(mapped.id, runIds);
    }
    if ((runIds.length === 0 && !harnessSessionId) || typeof application?.cleanupRunArtifacts !== "function") {
      throw new Error("Harness session cleanup is unavailable");
    }
    return await application.cleanupRunArtifacts(runIds, harnessSessionId);
  }
  if (target === "host.configure") {
    const provider = await configureProvider({
      provider_id: String(args.provider_id || ""),
      base_url: String(args.base_url || ""),
      model: String(args.model || ""),
      host_secret_value: String(args.host_secret_value || ""),
    });
    const mcpEndpoint = String(args.mcp_endpoint || "");
    const mcpState = await ensureLoopbackMcp(mcpEndpoint);
    const plugins = application?.services?.plugins?.list?.() || [];
    return {
      provider: { profileId: provider.providerId, model: provider.model, endpoint: provider.endpoint, configured: Boolean(provider.secret) },
      mcp: { configured: Boolean(mcpEndpoint), connected: Boolean(mcpState?.connected) },
      builtInCoordination: plugins.some((item) => item?.id === "built-in.coordination" && item?.executable === true),
    };
  }
  if (target === "project-index.snapshot") return publicProjectIndexSnapshot(index?.snapshot?.());
  if (target === "project-index.build") return publicProjectIndexSnapshot(await index?.build(String(args.project_root || process.cwd()), true));
  if (target === "project-index.search") {
    const scope = command.selected_project === true ? "selected-project" : "indexed";
    return index?.search(String(args.project_root || ""), String(args.query || ""), scope);
  }
  throw new Error(`unsupported Harness operation: ${target}`);
}

async function scheduleOperation(command) {
  const scheduler = application.services.scheduler;
  if (command.op === "scheduler.snapshot") {
    const scope = typeof command.history_for === "string" ? {scheduleId:command.history_for}
      : command.history_scope === "by-schedule" ? "by-schedule" : "recent";
    const result = scheduler.snapshot(scope);
    result.definitions = result.definitions.map(d => ({...d, native_session_id:directory.nativeIdFor(d.target.sessionId)}));
    return result;
  }
  if (command.op === "scheduler.prepare" || command.op === "scheduler.create") {
    return scheduleAdmissions.run(async () => {
      const key = command.submission_id;
      const id = key === undefined ? undefined : scheduleSubmissionId(key);
      const prior = key === undefined ? undefined : scheduler.submitted(key);
      if (prior) {
        if (prior.status === "deleted" && command.op === "scheduler.create") throw new Error("原定时任务已移除，请重新创建。");
        if (directory.nativeIdFor(prior.target.sessionId) !== command.native_session_id) throw new Error("提交标识已属于其他会话。");
        return {id, schedule:prior};
      }
      const draft = {name:command.title, prompt:command.prompt,
        schedule:{kind:"cron",expression:command.cron,timeZone:command.time_zone||"Asia/Shanghai"}};
      scheduler.validateDraft(draft);
      if (command.op === "scheduler.prepare") {
        if (command.workdir !== undefined && !directory.route(command.native_session_id)) {
          const reason = await unavailableProjectReason(command.workdir);
          if (reason) throw new Error(reason);
        }
        return {id, schedule:null};
      }
      if (command.session) await ensureCollaborationSessions([command.session]);
      const target = directory.route(command.native_session_id);
      if (!target) throw new Error("目标会话尚未注册");
      return {schedule:await scheduler.create({...draft, target:{kind:"existing-session",sessionId:target.id}},key)};
    });
  }
  if (command.op === "scheduler.delete") {
    return scheduleAdmissions.run(async () => {
      if (command.submission_id) {
        const prior = scheduler.submitted(command.submission_id);
        if (!prior) return {changed:false};
        if (prior.id !== command.id || directory.nativeIdFor(prior.target.sessionId) !== command.native_session_id)
          throw new Error("定时任务所属会话已经改变。");
      }
      return {changed:await scheduler.delete(command.id)};
    });
  }
  if (command.op === "scheduler.claim") return {due:(await scheduler.claimDue()).map(d => ({...d, native_session_id:directory.nativeIdFor(d.target.sessionId)}))};
  if (command.op === "scheduler.defer") { await scheduler.deferExternal(command.id, command.claim_id); return {ok:true}; }
  if (command.op === "scheduler.update") {
    const edit = {name:command.title,prompt:command.prompt,schedule:{kind:"cron",expression:command.cron,timeZone:command.time_zone||"Asia/Shanghai"}};
    try { return {changed:await scheduler.update(command.id, edit, command.original)}; }
    catch (error) {
      if (error instanceof ScheduleEditConflict) return {changed:false, conflict:true};
      throw error;
    }
  }
  if (command.op === "scheduler.record") { await scheduler.recordExternal(command.id, command.accepted, command.detail, command.claim_id); return {ok:true}; }
  if (command.op === "scheduler.toggle") return {changed:await scheduler.setEnabled(command.id, Boolean(command.enabled))};
  throw new Error("Unknown scheduler operation");
}

async function handleControl(command) {
  const requestId = String(command.request_id || "");
  try {
    let data;
    if (command.op === "turn.workspace-policy") {
      data = {needs_snapshot: !command.planning && !isConversationOnlyTurn(command.user_text, command.document_context)};
    } else if (command.op === "run.steer") {
      const owned = activeRuns.get(String(command.native_session_id || ""));
      if (!owned?.runId) throw new Error("当前会话没有可引导的前台运行");
      data = { receipt: await runtime.steer(owned.runId, String(command.message || "")) };
    } else if (command.op.startsWith("scheduler.")) {
      data = await scheduleOperation(command);
    } else if (command.op === "goals.load") {
      data = { goals: await application.services.storage.loadSetting("viniper.goals.v2") ?? null };
    } else if (command.op === "goals.save") {
      await application.services.storage.saveSetting("viniper.goals.v2", command.goals || {});
      data = { saved: true };
    } else if (command.op === "collaboration.snapshot") {
      data = publicCollaborationSnapshot(command.visible_native_session_ids);
    } else if (command.op === "sessions.ensure") {
      const rows = Array.isArray(command.sessions) ? command.sessions : [];
      data = { ensured: await ensureCollaborationSessions(rows) };
    } else if (command.op === "sessions.snapshot") {
      data = publicSessionSnapshot(command);
    } else if (command.op === "sessions.prepare-delete") {
      data = await scheduleAdmissions.run(() => directory.prepare(String(command.native_session_id || ""), String(command.deletion_id || "")));
    } else if (command.op === "sessions.abort-delete") {
      data = await directory.abort(String(command.native_session_id || ""), String(command.deletion_id || ""));
    } else if (command.op === "sessions.delete" || command.op === "sessions.commit-delete") {
      const receipt = command.op === "sessions.commit-delete"
        ? {ticket:String(command.deletion_id || ""), owner:command.expected_owner} : undefined;
      data = await directory.remove(String(command.native_session_id || ""), receipt);
    } else if (command.op === "harness.snapshot") {
      data = publicHarnessSnapshot();
    } else if (command.op === "harness.operation") {
      data = await handleHarnessOperation(command);
    } else if (command.op === "permissions.snapshot") {
      data = { pending: application?.services?.runtime?.pendingToolApprovals?.() || [] };
    } else if (command.op === "permission.resolve") {
      const sessionId = String(command.session_id || "");
      const runId = String(command.run_id || "");
      const callId = String(command.call_id || "");
      const decision = ["allow-once", "allow-always"].includes(command.decision) ? command.decision : "reject";
      if (!sessionId || !runId || !callId) throw new Error("permission resolve requires session_id, run_id and call_id");
      // The native server owns the stable/native session id, while the
      // Harness runtime owns a durable session id.  Resolve against the
      // mapped Harness session so a pending approval is correlated to the
      // same session/run/call that emitted the interaction event.
      const mapped = directory.route(sessionId);
      const ownedRun = activeRuns.get(sessionId);
      const harnessSessionId = mapped?.id || ownedRun?.harnessSessionId || sessionId;
      data = { resolved: await application.services.runtime.resolveToolApproval(harnessSessionId, runId, callId, decision) };
    } else if (command.op === "diagnostics.export") {
      // Only the host creates this private directory; the renderer never supplies a destination.
      const directory = command.report_directory;
      if (typeof directory !== "string" || !/^diagnostics-[A-Za-z0-9_-]{1,64}$/.test(directory)) {
        throw new Error("Invalid diagnostic export directory");
      }
      const file = await fsp.open(path.join(runtimeRoot, directory, "report.json"), "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(application.getDiagnosticsPreview(), null, 2), "utf8");
        data = { exported: true };
      } finally {
        await file.close();
      }
    } else if (command.op === "capabilities.snapshot") {
      const host = application?.services || services || {};
      data = {
        collaboration: typeof application?.delegateTask === "function",
        subagents: typeof application?.spawnSubagent === "function" && Boolean(host.subagentService),
        plugins: Boolean(host.plugins),
        project_index: Boolean(host.projectIndex),
        lsp: Boolean(host.lspService),
        local_models: Boolean(host.localModels),
        extensions: Boolean(host.extensionManager),
        mcp: Boolean(host.extensionManager),
        review: Boolean(host.reviewService),
        composition: Boolean(host.compositionService),
        provider_settings: Boolean(host.providerSettings),
      };
    } else if (command.op === "plugins.snapshot") {
      await connectDesktopMcp();
      const host = application?.services || services || {};
      const plugins = typeof host.plugins?.list === "function" ? host.plugins.list() : [];
      data = {
        plugins: plugins.filter(plugin => plugin.classification === "built-in").map((plugin) => ({
          id: String(plugin.id || plugin.name || ""),
          name: String(plugin.name || plugin.id || ""),
          status: plugin.tools.every(name => services.toolRegistry.has(name)) ? "available" : "unavailable",
          tools: plugin.tools,
          icon: ({ "built-in.documents": "files", "built-in.math-documents": "math", "built-in.project": "code", "built-in.research": "search", "built-in.coordination": "chat" })[plugin.id] || "plugin",
          description: ({"built-in.documents":"读取和精确修改 Word 文档，以事务处理 SQLite 数据。", "built-in.math-documents":"精确核对区间实根数，编译带题图的师生讲义，查看 PDF 页面。", "built-in.project":"检索项目、修改代码、查看差异并运行验证。", "built-in.research":"读取公开网页与 GitHub 仓库资料。", "built-in.coordination":"通过已注册的工具安排会话协作与任务委派。"})[plugin.id] || "已注册的本机工具扩展。",
          built_in: plugin.classification === "built-in",
        })).filter((plugin) => plugin.id),
      };
      for (const connection of host.extensionManager?.snapshot().mcpConnections || []) {
        const prefix = "mcp." + connection.id + ".";
        const tools = services.toolRegistry.descriptors().map(tool => tool.name).filter(name => name.startsWith(prefix));
        data.plugins.push({id: prefix.slice(0,-1), name: connection.id === "workstation-loopback" ? "Viniper 本机 MCP" : connection.id,
          tools, status: connection.connected ? "available" : "unavailable", icon:"plugin",
          description: "通过 MCP 发现的本机工具", built_in:false});
      }
    } else if (command.op === "collaboration.delegate") {
      requireVisibleNativeSessions(command, command.source_native_session_id, command.target_native_session_id);
      const source = directory.route(command.source_native_session_id);
      const target = directory.route(command.target_native_session_id);
      if (!source || !target) throw new Error("委派需要两个已映射的 Viniper Harness 会话");
      const receipt = await application.delegateTask(source.id, target.id, String(command.task || ""));
      data = { accepted: true, id: String(receipt?.id || receipt?.envelopeId || ""), status: String(receipt?.status || "queued") };
    } else if (command.op === "collaboration.wait") {
      requireVisibleNativeSessions(command, command.native_session_id, command.from_native_session_id);
      const session = directory.route(command.native_session_id);
      const source = directory.route(command.from_native_session_id);
      if (!session || (command.from_native_session_id && !source)) throw new Error("等待需要已映射的 Viniper Harness 会话");
      data = await application.waitForMessage(session.id, {
        ...(source ? { fromSessionId: source.id } : {}),
        ...(command.envelope_type ? { envelopeType: String(command.envelope_type) } : {}),
        ...(command.correlation_id ? { correlationId: String(command.correlation_id) } : {}),
        ...(Number(command.timeout_ms) > 0 ? { timeoutMs: Number(command.timeout_ms) } : {}),
      });
    } else {
      throw new Error(`unsupported control operation: ${command.op}`);
    }
    await writeControlReply(command, { type: "control.response", request_id: requestId, ok: true, data });
  } catch (error) {
    writeLine({ type: "control.response", request_id: requestId, ok: false, error: String(error?.message || error) });
  }
}

async function bootstrap() {
  await bindings.load();
  const projectPrivateRoots = JSON.parse(process.env.VINIPER_HARNESS_PROJECT_PRIVATE_ROOTS || "[]");
  if (!Array.isArray(projectPrivateRoots) || !projectPrivateRoots.every(root => typeof root === "string" && path.isAbsolute(root))) {
    throw new Error("Invalid host project scope");
  }
  const bundle = await createHarnessApplication({
    dataRoot: runtimeRoot,
    assetsRoot,
    projectPrivateRoots,
    workingDirectory: process.env.VINIPER_HARNESS_WORKDIR || process.cwd(),
    secretVault,
    approvalHostMode: "interactive",
    rememberToolApprovals: true,
    previewFullAccessDefaults: true,
    externalScheduleDispatch: true,
    maxConcurrentRuns: 3,
    interruptedRunPolicy: "fail",
    ...(reviewProviderLimit ? { providerRequestLimits: { review: reviewProviderLimit } } : {}),
    claudeCode: { enabled: false },
    allowExternalNetwork,
  });
  application = bundle.application;
  runtime = bundle.runtime;
  directory = new NativeSessionDirectory(bindings, runtime, nativeId => activeRuns.has(nativeId));
  services = bundle;
  writeLine({
    type: "bridge.ready",
    engine: "harness-runtime",
    contract: "harness-application-port.v2",
    allow_external_network: Boolean(application.services?.providerSettings?.allowExternalNetwork),
    provider_mode: demoFixtureEnabled ? "demo-fixture" : "configured-provider",
  });
}

async function dispatch(command) {
  if (command.op === "cancel") {
    const owned = activeRuns.get(String(command.native_session_id || ""));
    if (owned) {
      owned.cancelRequested = true;
      if (owned.runId) await runtime.cancelRun(owned.runId);
    }
    return;
  }
  if (command.op === "run") {
    try {
      await run(command);
    } catch (error) {
      writeLine({ type: "runtime.failed", engine: "harness-runtime", contract: "harness-application-port.v2",
        native_session_id: String(command.native_session_id || ""), message: String(error?.message || error) });
    }
    return;
  }
  await handleControl(command);
}

async function main() {
  const lease = await acquireDataRootLease(runtimeRoot, "Viniper 桌面");
  const requests = new PendingOperations();
  try {
    await bootstrap();
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      let command;
      try { command = JSON.parse(line); } catch { return; }
      if (typeof command?.op === "string") requests.track(dispatch(command));
    });
    await new Promise((resolve) => rl.once("close", resolve));
  } finally {
    await requests.drain();
    await application?.dispose();
    await lease.release();
  }
}

void main().catch((error) => {
  writeLine({ type: "bridge.failed", engine: "harness-runtime", message: String(error?.message || error) });
  process.exitCode = 1;
});
