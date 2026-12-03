import { ProviderActivityEvent, ProviderDescriptor, ProviderEvent, ProviderRequest } from "../../core/provider-contracts";
import { LocalAgentPolicy } from "../local-models/local-agent-policy";

export interface ModelProvider {
  readonly descriptor: ProviderDescriptor;
  runtimePolicyFor?(model: string): LocalAgentPolicy | undefined;
  analyzeImage?(input: { model: string; image: string; prompt: string; reasoning?: string }, signal: AbortSignal, onActivity?: (event: ProviderActivityEvent) => Promise<void>): Promise<{ text: string; usage?: import("../../core/telemetry-contracts").TokenUsage }>;
  stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}

/** Host-only client for an explicitly submitted model. Never part of an intent or durable snapshot. */
export interface PreparedProviderRoute {
  modelId: string;
  provider: ModelProvider;
}
