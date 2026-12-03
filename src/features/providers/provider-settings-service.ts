import type { PreparedProviderRoute } from "./model-provider";
import { SerialOperations } from "../../core/serial-operations";
import type { LocalDeploymentContext } from "../local-models/local-request-budget";
import { cloneJson } from "../../core/json-snapshot";
import { ProviderSettingsPersistence } from "../../core/ports";
import {
  ProviderCatalogSnapshot,
  ProviderProfile,
  ProviderEnabledCapabilities,
  ProviderProfileConfiguration,
} from "../../core/provider-contracts";
import { ProviderConnectionSettings } from "../../core/security-contracts";
import { SecretService } from "../secrets/secret-service";
import { createProfileProvider } from "./provider-factory";
import { normalizeCapabilityOverrides, withEnabledCapabilities } from "./provider-capabilities";
import { defaultModelCatalog, ProviderProfileCatalog, providerSecretId } from "./provider-profile-catalog";
import { ProviderRegistry } from "./provider-registry";
import { discoverProfileModels } from "./model-discovery";
import {
  GeminiServerStateBoundary,
  ModelCatalogState,
  ProviderNetworkSettings,
} from "../../core/provider-runtime-contracts";

export interface ModelRouteOptions {
  endpoint?: string;
  capabilities?: Partial<ProviderEnabledCapabilities>;
}

export interface ModelCatalogRefreshResult {
  status: ModelCatalogState["status"];
  models: string[];
  removedModelIds: string[];
  message: string;
}

export type ProviderSettingsListener = (settings: ProviderConnectionSettings) => void;

export class ProviderSettingsService {
  private settings: ProviderConnectionSettings = { schemaVersion: 2, profiles: {} };
  private readonly writes = new SerialOperations();
  private readonly catalogViews = new Map<string, ProviderProfileConfiguration>();
  private readonly listeners = new Set<ProviderSettingsListener>();

  private readonly catalog: ProviderProfileCatalog;
  private readonly now: () => number;
  readonly allowExternalNetwork: boolean;

  constructor(
    private readonly persistence: ProviderSettingsPersistence,
    private readonly secrets: SecretService,
    private readonly registry: ProviderRegistry,
    private readonly options: {
      catalog?: ProviderProfileCatalog;
      now?: () => number;
      fetchImpl?: typeof fetch;
      allowExternalNetwork?: boolean;
      localDeployment?: LocalDeploymentContext;
    } = {},
  ) {
    this.catalog = options.catalog ?? new ProviderProfileCatalog();
    this.now = options.now ?? Date.now;
    this.allowExternalNetwork = options.allowExternalNetwork === true;
  }

  initialize(): Promise<void> {
    return this.writes.run(async () => {
      const restored = this.catalog.normalizeSettings(await this.persistence.loadProviderSettings());
      await this.applyCredentials(restored, Object.keys(restored.profiles));
    });
  }

  subscribe(listener: ProviderSettingsListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  snapshot(): ProviderConnectionSettings {
    return cloneJson(this.visibleSettings());
  }

  catalogSnapshot(): ProviderCatalogSnapshot {
    return this.catalog.snapshot(this.visibleSettings(), (id) => this.secrets.isConfigured(id));
  }

  async setEndpoint(profileId: string, endpoint: string): Promise<boolean> {
    const profile = this.catalog.get(profileId);
    const normalized = normalizedEndpoint(endpoint);
    if (!normalized) return false;
    return this.editProfile(profileId, configuration => {
      applyEndpoint(configuration, normalized);
      configuration.connectionState = this.credentialsReady(profileId) ? "ready" : "not-configured";
      configuration.message = profile.endpoint.mode === "fixed"
        ? "端点覆写已保存；真实连接尚未验证。"
        : "手工端点已保存；真实连接尚未验证。";
    }, "unregister");
  }

  async setManualModel(profileId: string, model: string, route?: ModelRouteOptions): Promise<boolean> {
    const edit = this.modelEdit(profileId, model, route);
    return edit ? this.editProfile(profileId, edit) : false;
  }

  /** Freeze the native submission in the same order as its settings and credential writes. */
  async prepareHostRoute(profileId: string, model: string, route: ModelRouteOptions, credential: string): Promise<PreparedProviderRoute | undefined> {
    const edit = this.modelEdit(profileId, model, route);
    if (!edit) throw new Error("模型或服务端点配置无效。");
    return this.writes.run(async () => {
      const prior = this.configuration(profileId);
      const draft = cloneJson(prior);
      edit(draft);
      if (credential) {
        const fieldId = "api-key";
        this.authField(profileId, fieldId);
        if (!credential.trim()) throw new Error("请输入本次模型服务的凭据。");
        if (draft.endpoint !== prior.endpoint) {
          // Persist the unavailable destination first. A restart between stores cannot reuse the prior grant.
          await this.saveProfile({
            ...draft, pendingCredentialField: fieldId, connectionState: "not-configured",
            message: "请保存新端点的凭据。",
          }, "unregister");
        }
        const saved = await this.secrets.setSecret(providerSecretId(profileId, fieldId), credential);
        if (!saved.configured) throw new Error("本次模型服务凭据未保存。");
        const next = { ...this.settings, profiles: { ...this.settings.profiles, [profileId]: draft } };
        await this.applyCredentials(next, [profileId], fieldId);
      } else {
        await this.saveProfile(draft, "sync");
      }
      const state = this.catalog.state(this.settings, profileId, id => this.secrets.isConfigured(id));
      return state.selectable ? { modelId: model.trim(), provider: this.registry.get(profileId, model.trim()) } : undefined;
    });
  }

  private modelEdit(profileId: string, model: string, route?: ModelRouteOptions) {
    this.catalog.get(profileId);
    const normalized = model.trim();
    const endpoint = route?.endpoint === undefined ? undefined : normalizedEndpoint(route.endpoint);
    if (!normalized || (route?.endpoint !== undefined && !endpoint)) return undefined;
    const capabilities = route?.capabilities && { ...route.capabilities };
    return (configuration: ProviderProfileConfiguration) => {
      if (endpoint) applyEndpoint(configuration, endpoint);
      configuration.models = [...new Set([...configuration.models, normalized])];
      configuration.selectedModel = normalized;
      configuration.connectionState = this.credentialsReady(profileId) ? "ready" : "not-configured";
      configuration.message = "模型 ID 已保存；尚未通过真实账户验证。";
      if (capabilities) this.applyModelCapabilities(profileId, configuration, capabilities);
    };
  }

  setCustomOptions(input: {
    authMode: "bearer" | "x-api-key" | "api-key";
    capabilities: Partial<ProviderEnabledCapabilities>;
  }): Promise<boolean> {
    const { authMode, capabilities } = cloneJson(input);
    return this.editProfile("openai-compatible", configuration => {
      configuration.customAuthMode = authMode;
      this.writeCapabilityOverrides("openai-compatible", configuration, capabilities);
      configuration.message = "自定义能力声明已保存；由用户声明，不代表真实验证。";
    });
  }

  setEnabledCapabilities(profileId: string, capabilities: Partial<ProviderEnabledCapabilities>): Promise<boolean> {
    const overrides = { ...capabilities };
    return this.editProfile(profileId, configuration => {
      this.applyModelCapabilities(profileId, configuration, overrides);
    });
  }

  async saveSecret(profileId: string, fieldId: string, value: string): Promise<{ configured: boolean; message: string }> {
    return this.writes.run(async () => {
      this.authField(profileId, fieldId);
      const result = await this.secrets.setSecret(providerSecretId(profileId, fieldId), value);
      await this.applyCredentials(this.settings, [profileId], result.configured ? fieldId : undefined);
      return result;
    });
  }

  async deleteSecret(profileId: string, fieldId: string): Promise<{ configured: false; message: string }> {
    return this.writes.run(async () => {
      this.authField(profileId, fieldId);
      const result = await this.secrets.deleteSecret(providerSecretId(profileId, fieldId));
      await this.applyCredentials(this.settings, [profileId]);
      return result;
    });
  }

  async testConnection(profileId: string, signal = new AbortController().signal): Promise<{
    connected: boolean;
    models: string[];
    message: string;
  }> {
    await this.writes.settled();
    const state = this.catalog.state(this.settings, profileId, id => this.secrets.isConfigured(id));
    if (!state.endpointReady) return { connected: false, models: [], message: "请先填写有效的完整端点。" };
    if (!state.credentialsReady) return { connected: false, models: [], message: "请先保存全部必需凭据。" };
    const result = await this.refreshModelCatalog(profileId, signal);
    return {
      connected: state.profile.modelDiscovery.mode === "openai-models" && (result.status === "current" || result.status === "changed"),
      models: result.models, message: result.message,
    };
  }

  async refreshModelCatalog(profileId: string, signal = new AbortController().signal): Promise<ModelCatalogRefreshResult> {
    const start = await this.writes.run(async () => {
      const { profile, configuration, credentialsReady, endpointReady } =
        this.catalog.state(this.settings, profileId, id => this.secrets.isConfigured(id));
      const previous = configuration.modelCatalog ?? defaultModelCatalog();
      const lastAttemptAt = this.now();
      if (!endpointReady || !credentialsReady) {
        configuration.connectionState = "failed";
        configuration.message = "请先填写有效端点并保存必需凭据。";
        configuration.modelCatalog = { ...previous, status: "failed", lastAttemptAt, message: configuration.message };
        this.catalogViews.set(profileId, configuration);
        this.publish();
        return { result: catalogResult(configuration) };
      }
      if (profile.modelDiscovery.mode !== "openai-models") {
        configuration.connectionState = "ready";
        configuration.message = "此 Provider 没有统一模型发现接口；请手工填写模型 ID。";
        configuration.modelCatalog = { ...previous, status: configuration.models.length ? "current" : "unknown", message: configuration.message };
        await this.saveProfile(configuration, "sync");
        return { result: catalogResult(configuration) };
      }
      configuration.connectionState = "checking";
      configuration.message = "正在读取模型列表；不会生成内容。";
      configuration.modelCatalog = { ...previous, status: "checking", lastAttemptAt, message: configuration.message };
      this.catalogViews.set(profileId, configuration);
      this.publish();
      return { check: { profile, configuration, previous, lastAttemptAt, resolveSecret: this.credentialReader(profile) } };
    });
    if (start.result) return start.result;
    const { profile, configuration, previous, lastAttemptAt, resolveSecret } = start.check;
    let models: string[] | undefined, problem: string | undefined;
    try {
      models = await discoverProfileModels({
        profile, configuration, fetchImpl: this.options.fetchImpl, allowExternalNetwork: this.allowExternalNetwork,
        resolveSecret,
      }, signal);
    } catch (error) {
      problem = error instanceof Error ? error.message : "模型目录刷新失败。";
    }
    return this.writes.run(async () => {
      const draft = cloneJson(this.configuration(profileId));
      if (this.catalogViews.get(profileId) !== configuration) {
        return { ...catalogResult(draft), status: "failed", message: "模型配置或刷新请求已更新，本次结果已忽略。" };
      }
      if (models) {
        const removedModelIds = previous.lastSuccessfulAt == null ? [] : draft.models.filter(id => !models.includes(id));
        const lastSuccessfulAt = this.now();
        draft.models = models;
        if (!draft.selectedModel || !models.includes(draft.selectedModel)) draft.selectedModel = models[0];
        draft.lastCheckedAt = lastSuccessfulAt;
        draft.connectionState = "connected";
        draft.message = `已读取 ${models.length} 个模型；未发起生成。`;
        draft.modelCatalog = { status: removedModelIds.length ? "changed" : "current", lastAttemptAt, lastSuccessfulAt, removedModelIds, message: draft.message };
      } else {
        draft.connectionState = "failed";
        draft.message = problem ?? "模型目录刷新失败。";
        draft.modelCatalog = { ...previous, status: "failed", lastAttemptAt, message: draft.message };
      }
      try {
        await this.saveProfile(draft, models ? "sync" : "keep");
      } finally {
        if (this.catalogViews.delete(profileId)) this.publish();
      }
      return catalogResult(draft);
    });
  }

  async refreshStaleModelCatalogs(now = this.now()): Promise<void> {
    for (const profile of this.catalog.list()) {
      const configuration = this.configuration(profile.id);
      const state = this.catalog.state(this.settings, profile.id, (id) => this.secrets.isConfigured(id));
      const modelCatalog = configuration.modelCatalog ?? defaultModelCatalog();
      const stale = !modelCatalog.lastSuccessfulAt
        || now - modelCatalog.lastSuccessfulAt > 24 * 60 * 60 * 1000;
      if (profile.modelDiscovery.mode !== "openai-models" || !stale || !state.credentialsReady) continue;
      await this.refreshModelCatalog(profile.id);
    }
  }

  async setNetworkSettings(profileId: string, input: ProviderNetworkSettings): Promise<boolean> {
    if (input.tlsVerification !== "required") return false;
    if (input.mode === "profile" && input.proxyUrl) {
      try {
        const parsed = new URL(input.proxyUrl);
        if (!parsed.host) return false;
      } catch {
        return false;
      }
    }
    const network: ProviderNetworkSettings = {
      mode: input.mode === "profile" ? "profile" : "system",
      ...(input.proxyUrl ? { proxyUrl: input.proxyUrl } : {}),
      ...(input.proxyKind ? { proxyKind: input.proxyKind } : {}),
      ...(input.proxyCredentialRef ? { proxyCredentialRef: input.proxyCredentialRef } : {}),
      ...(input.customCaRef ? { customCaRef: input.customCaRef } : {}),
      tlsVerification: "required",
    };
    return this.editProfile(profileId, configuration => {
      configuration.network = network;
      configuration.message = "网络设置已保存；TLS 校验始终开启。";
    });
  }

  async setGeminiServerState(
    profileId: string,
    input: { enabled: boolean; boundary?: GeminiServerStateBoundary },
  ): Promise<boolean> {
    const profile = this.catalog.get(profileId);
    if (profile.protocol !== "gemini-interactions") return false;
    if (input.enabled && (!input.boundary || Object.values(input.boundary).some((item) => !item.trim()))) return false;
    const geminiServerState = {
      enabled: input.enabled,
      ...(input.enabled && input.boundary ? { boundary: cloneJson(input.boundary) } : {}),
      localHistoryAuthoritative: true as const,
      remoteDeleteOnDisable: false as const,
    };
    return this.editProfile(profileId, configuration => {
      configuration.geminiServerState = geminiServerState;
      configuration.message = geminiServerState.enabled
        ? "Gemini server-state 已启用；保存/保留/删除边界来自当前端点声明。"
        : "Gemini server-state 已关闭；本地历史仍是权威，未声明远端删除。";
    });
  }

  isModelAvailable(profileId: string, model: string): boolean {
    if (profileId === "demo") return model === "demo-default";
    const configuration = this.settings.profiles[profileId];
    return Boolean(configuration && !configuration.pendingCredentialField && configuration.models.includes(model));
  }

  private async applyCredentials(settings: ProviderConnectionSettings, ids: string[], confirmedField?: string): Promise<void> {
    const next = { ...settings, profiles: { ...settings.profiles } };
    for (const id of ids) {
      const configuration = cloneJson(settings.profiles[id]);
      if (confirmedField && configuration.pendingCredentialField === confirmedField) delete configuration.pendingCredentialField;
      next.profiles[id] = configuration;
      if (!this.credentialsReady(id, next)) {
        configuration.connectionState = "not-configured";
        configuration.message = "请保存全部必需凭据；界面不会回显明文。";
        // A removed secret is already unavailable in the vault, even if saving its status fails.
        this.registry.unregister(id);
      } else if (configuration.connectionState === "not-configured" || configuration.connectionState === "failed") {
        configuration.connectionState = "ready";
        configuration.message = configuration.models.length
          ? "凭据与模型已配置；真实调用仍未验证。"
          : "凭据已配置；请获取或填写模型 ID。";
      }
    }
    await this.commit(next, ids, "sync");
  }

  private visibleSettings(): ProviderConnectionSettings {
    if (!this.catalogViews.size) return this.settings;
    return { ...this.settings, profiles: { ...this.settings.profiles, ...Object.fromEntries(this.catalogViews) } };
  }

  private configuration(profileId: string): ProviderProfileConfiguration {
    const configuration = this.settings.profiles[profileId];
    if (!configuration) throw new Error(`未知 Provider profile '${profileId}'。`);
    return configuration;
  }

  private authField(profileId: string, fieldId: string): void {
    const profile = this.catalog.effectiveProfile(this.settings, profileId);
    if (!profile.auth.some((field) => field.id === fieldId)) throw new Error("该 Provider 未声明此凭据字段。");
  }

  private credentialsReady(profileId: string, settings = this.settings): boolean {
    return this.catalog.state(settings, profileId, (id) => this.secrets.isConfigured(id)).credentialsReady;
  }

  private applyModelCapabilities(profileId: string, configuration: ProviderProfileConfiguration, overrides: Partial<ProviderEnabledCapabilities>): void {
    this.writeCapabilityOverrides(profileId, configuration, overrides);
    configuration.message = configuration.selectedModel
      ? `当前模型 ${configuration.selectedModel} 的能力开关已保存；未确认能力仍不代表真实验证。`
      : "Provider 能力开关已保存；未确认能力仍不代表真实验证。";
  }

  private writeCapabilityOverrides(
    profileId: string,
    configuration: ProviderProfileConfiguration,
    capabilities: Partial<ProviderEnabledCapabilities>,
  ): void {
    const profile = this.catalog.get(profileId);
    const modelKey = configuration.selectedModel ?? "*";
    configuration.enabledCapabilitiesByModel ??= {};
    configuration.enabledCapabilitiesByModel[modelKey] = normalizeCapabilityOverrides(profile, capabilities);
  }

  private editProfile(profileId: string, edit: (draft: ProviderProfileConfiguration) => void,
    registration: RegistrationUpdate = "sync"): Promise<boolean> {
    return this.writes.run(async () => {
      const draft = cloneJson(this.configuration(profileId));
      edit(draft);
      await this.saveProfile(draft, registration);
      return true;
    });
  }

  private saveProfile(draft: ProviderProfileConfiguration, registration: RegistrationUpdate): Promise<void> {
    const next = { ...this.settings, profiles: { ...this.settings.profiles, [draft.profileId]: draft } };
    return this.commit(next, [draft.profileId], registration);
  }

  private async commit(next: ProviderConnectionSettings, ids: string[], registration: RegistrationUpdate): Promise<void> {
    await this.persistence.saveProviderSettings(next);
    this.settings = next;
    for (const id of ids) {
      this.catalogViews.delete(id);
      if (registration === "keep") continue;
      const state = this.catalog.state(next, id, key => this.secrets.isConfigured(key));
      if (registration === "unregister" || !state.selectable) {
        this.registry.unregister(id);
        continue;
      }
      const options = {
        localDeployment: this.options.localDeployment,
        profile: state.profile,
        configuration: state.configuration,
        allowExternalNetwork: this.allowExternalNetwork,
        resolveSecret: this.credentialReader(state.profile),
        fetchImpl: this.options.fetchImpl,
      };
      const current = createProfileProvider(options);
      this.registry.register(current, modelId => {
        if (modelId === state.configuration.selectedModel) return current;
        const configuration = { ...state.configuration, selectedModel: modelId, models: [modelId] };
        return createProfileProvider({ ...options, configuration, profile: withEnabledCapabilities(state.profile, configuration) });
      });
    }
    this.publish();
  }

  private credentialReader(profile: ProviderProfile): (fieldId: string) => Promise<string | null> {
    const readers = new Map(profile.auth.map(field => [
      field.id, this.secrets.bindReader(providerSecretId(profile.id, field.id)),
    ]));
    return fieldId => readers.get(fieldId)?.() ?? Promise.resolve(null);
  }

  private publish(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
}

type RegistrationUpdate = "sync" | "unregister" | "keep";

function catalogResult(configuration: ProviderProfileConfiguration): ModelCatalogRefreshResult {
  const catalog = configuration.modelCatalog ?? defaultModelCatalog();
  return { status: catalog.status, models: [...configuration.models], removedModelIds: [...catalog.removedModelIds], message: configuration.message };
}

function normalizedEndpoint(value: string): string | undefined {
  const endpoint = value.trim().replace(/\/+$/u, "");
  return /^https?:\/\//u.test(endpoint) ? endpoint : undefined;
}

function applyEndpoint(configuration: ProviderProfileConfiguration, endpoint: string): void {
  if (configuration.endpoint === endpoint) return;
  configuration.endpoint = endpoint;
  configuration.modelCatalog = defaultModelCatalog();
  delete configuration.lastCheckedAt;
}
