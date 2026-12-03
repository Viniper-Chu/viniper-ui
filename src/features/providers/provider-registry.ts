import { ProviderCapabilityName, ProviderDescriptor, ProviderProfile } from "../../core/provider-contracts";
import { DemoProvider } from "./demo-provider";
import { ModelProvider } from "./model-provider";
import { isProviderCapabilityEnabled } from "./provider-capabilities";
import { PROVIDER_PROFILES } from "./profiles";

interface Registration {
  descriptor: ProviderDescriptor;
  client?: (modelId?: string) => ModelProvider | undefined;
}

function copyDescriptor(descriptor: ProviderDescriptor): ProviderDescriptor {
  return { ...descriptor, capabilities: [...descriptor.capabilities], models: descriptor.models.map(model => ({ ...model })) };
}

export class ProviderRegistry {
  private readonly entries = new Map<string, Registration>();

  constructor(demoDelayMs = 500, profiles: ProviderProfile[] = PROVIDER_PROFILES) {
    this.register(new DemoProvider(demoDelayMs));
    for (const profile of profiles) this.registerDescriptor(profilePlaceholder(profile));
  }

  find(id: string, modelId?: string): ModelProvider | undefined {
    return this.entries.get(id)?.client?.(modelId);
  }

  get(id: string, modelId?: string): ModelProvider {
    const provider = this.find(id, modelId);
    if (!provider) throw new Error(`Provider '${id}' 尚未连接，请先完成模型配置。`);
    return provider;
  }

  list(): ProviderDescriptor[] {
    return [...this.entries.values()].map(entry => copyDescriptor(entry.descriptor));
  }

  register(provider: ModelProvider, forModel?: (modelId: string) => ModelProvider): void {
    const descriptor = copyDescriptor(provider.descriptor);
    const clients = new Map<string, ModelProvider>();
    const models = new Set(descriptor.models.map(model => model.id));
    this.entries.set(descriptor.id, { descriptor, client(modelId) {
      if (!forModel || modelId === undefined) return provider;
      if (!models.has(modelId)) return undefined;
      const existing = clients.get(modelId);
      if (existing) return existing;
      const client = forModel(modelId);
      clients.set(modelId, client);
      return client;
    } });
  }

  registerDescriptor(descriptor: ProviderDescriptor): void {
    this.entries.set(descriptor.id, { ...this.entries.get(descriptor.id), descriptor: copyDescriptor(descriptor) });
  }

  unregister(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || id === "demo") return;
    this.entries.set(id, { descriptor: {
      ...entry.descriptor, available: false, configuration: "not-connected", realCallsEnabled: false, models: [],
    } });
  }
}

function profilePlaceholder(profile: ProviderProfile): ProviderDescriptor {
  return {
    id: profile.id,
    name: profile.label,
    label: `${profile.label} · ${profile.protocol} · 尚未连接`,
    configuration: "not-connected",
    available: false,
    realCallsEnabled: false,
    capabilities: Object.entries(profile.capabilities)
      .filter(([capability]) => isProviderCapabilityEnabled(profile, capability as ProviderCapabilityName))
      .map(([capability]) => capability),
    models: [],
    protocol: profile.protocol,
  };
}
