import { SerialOperations } from "../../core/serial-operations";
import { cloneJson } from "../../core/json-snapshot";
import { AgentRoutingRequest } from "../../core/contracts";
import { ProviderDescriptor } from "../../core/provider-contracts";
import { PreparedProviderRoute } from "./model-provider";
import { RoutingDecision, RoutingInput, RoutingSnapshot, SmartRoutingStrategy } from "../../core/routing-contracts";
import { RoutingPersistence } from "../../core/ports";
import { ProviderRegistry } from "./provider-registry";

export class SmartRoutingService {
  private readonly writes = new SerialOperations();
  private enabled = false;
  private strategy: SmartRoutingStrategy = "balanced";
  private lastDecision?: RoutingDecision;

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly now: () => number = Date.now,
    private readonly persistence?: RoutingPersistence,
  ) {}

  async initialize(): Promise<void> {
    const saved = await this.persistence?.loadRoutingSnapshot();
    if (saved) {
      this.enabled = saved.enabled;
      this.strategy = saved.strategy;
      this.lastDecision = saved.lastDecision;
    }
  }

  snapshot(): RoutingSnapshot {
    return cloneJson({ enabled: this.enabled, strategy: this.strategy, ...(this.lastDecision ? { lastDecision: this.lastDecision } : {}) });
  }

  setEnabled(enabled: boolean): Promise<void> {
    return this.updatePreferences({ enabled });
  }

  setStrategy(strategy: SmartRoutingStrategy): Promise<void> {
    return this.updatePreferences({ strategy });
  }

  submittedRoute({ provider, modelId }: PreparedProviderRoute): RoutingDecision {
    return this.remember({
      ...this.candidate(provider.descriptor.id, modelId, provider.descriptor),
      mode: "fixed", enabled: false, eligible: false, fallback: false,
      reason: "沿用本次提交时选择的模型服务。", frozenAt: this.now(),
    });
  }

  decide(
    input: RoutingInput,
    request?: AgentRoutingRequest,
  ): RoutingDecision {
    const fixed = this.candidate(input.providerId, input.modelId);
    if (request?.mode === "fixed") {
      const available = this.registry.list().some((provider) => provider.id === request.providerId
        && provider.available && provider.models.some((model) => model.id === request.modelId));
      const selected = available ? this.candidate(request.providerId, request.modelId) : fixed;
      return this.remember({
        ...selected,
        mode: "fixed",
        enabled: false,
        eligible: true,
        fallback: !available,
        reason: available ? "自动任务使用已冻结的固定模型。" : "自动任务固定模型已不可用，沿用目标会话模型。",
        frozenAt: this.now(),
      });
    }
    const requestedStrategy = request?.mode === "smart" ? request.strategy : this.strategy;
    if (!this.enabled || input.origin.kind !== "delegation") {
      if (request?.mode === "smart") return this.smartDecision(input, requestedStrategy);
      return this.remember({
        ...fixed,
        mode: "fixed",
        enabled: this.enabled,
        eligible: false,
        fallback: false,
        reason: this.enabled ? "智能分配只作用于尚未开始的委派任务；当前运行保持固定选择。" : "智能分配已关闭，沿用用户固定模型。",
        frozenAt: this.now(),
      });
    }
    return this.smartDecision(input, requestedStrategy);
  }

  private smartDecision(input: RoutingInput, strategy: SmartRoutingStrategy): RoutingDecision {
    const fixed = this.candidate(input.providerId, input.modelId);
    const candidates = this.registry.list()
      .filter(provider => provider.available && (provider.id !== "demo" || input.providerId === "demo"))
      .flatMap(provider => provider.models.flatMap(model => {
        const client = this.registry.find(provider.id, model.id);
        return client ? [this.candidate(provider.id, model.id, client.descriptor)] : [];
      }));
    const selected = [...candidates].sort((left, right) => this.compare(left, right, input, strategy))[0] ?? fixed;
    return this.remember({
      ...selected,
      mode: "smart",
      enabled: true,
      eligible: true,
      fallback: false,
      reason: this.reason(selected, strategy),
      frozenAt: this.now(),
    });
  }

  private candidate(providerId: string, modelId: string, provider: ProviderDescriptor | undefined = this.registry.find(providerId, modelId)?.descriptor
    ?? this.registry.list().find(item => item.id === providerId)) {
    const capabilities = provider?.capabilities ?? [];
    return {
      providerId,
      modelId,
      label: `${provider?.name ?? providerId} · ${modelId}`,
      capabilities,
      cacheImpact: capabilities.includes("cache") ? "reusable" as const : capabilities.length ? "unknown" as const : "none" as const,
    };
  }

  private compare(left: ReturnType<SmartRoutingService["candidate"]>, right: ReturnType<SmartRoutingService["candidate"]>, input: RoutingInput, strategy: SmartRoutingStrategy): number {
    const score = this.score(right, strategy) - this.score(left, strategy);
    if (score) return score;
    const affinity = (candidate: typeof left) => candidate.providerId === input.providerId
      ? (candidate.modelId === input.modelId ? 2 : 1) : 0;
    return affinity(right) - affinity(left)
      || left.modelId.localeCompare(right.modelId, "en")
      || left.providerId.localeCompare(right.providerId, "en");
  }

  private score(candidate: ReturnType<SmartRoutingService["candidate"]>, strategy: SmartRoutingStrategy): number {
    // The current catalog has no comparable model latency or memory measurements.
    if (strategy === "lightweight") return 0;
    const quality = candidate.capabilities.includes("reasoning") ? 4 : candidate.capabilities.includes("agent") ? 2 : 0;
    if (strategy === "quality") return quality * 10 + (candidate.cacheImpact === "reusable" ? 1 : 0);
    return quality * 5 + (candidate.cacheImpact === "reusable" ? 2 : 0);
  }

  private reason(candidate: ReturnType<SmartRoutingService["candidate"]>, strategy: SmartRoutingStrategy): string {
    if (strategy === "lightweight") return "缺少可比较的模型资源用量数据。同等条件下优先沿用会话模型及服务。";
    return `任务按${strategy === "quality" ? "质量优先" : "均衡"}选择；能力 ${candidate.capabilities.join("、") || "未声明"}；缓存影响 ${candidate.cacheImpact}。`;
  }

  private remember(decision: RoutingDecision): RoutingDecision {
    this.lastDecision = cloneJson(decision);
    return cloneJson(decision);
  }

  private updatePreferences(change: Partial<Pick<RoutingSnapshot, "enabled" | "strategy">>): Promise<void> {
    return this.writes.run(async () => {
      const next = { ...this.snapshot(), ...change };
      await this.persistence?.saveRoutingSnapshot(next);
      this.enabled = next.enabled;
      this.strategy = next.strategy;
    });
  }
}
