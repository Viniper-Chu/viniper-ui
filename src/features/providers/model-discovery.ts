import { ProviderTransport, type ProviderTransportOptions } from "./protocols/shared/provider-transport";

export async function discoverProfileModels(options: ProviderTransportOptions, signal: AbortSignal): Promise<string[]> {
  const { profile } = options;
  const transport = new ProviderTransport(options);
  const endpoint = discoveryEndpoint(profile.modelDiscovery.endpoint, transport.endpoint(), profile.endpoint.defaultUrl);
  const response = await transport.request({ method: "GET", signal }, endpoint);
  const payload = await response.json() as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown }> };
  const ids = [...(payload.data ?? []).map(item => item.id), ...(payload.models ?? []).map(item => item.name)]
    .filter((id): id is string => typeof id === "string" && !!id.trim());
  if (!ids.length) throw new Error("模型列表为空。");
  return [...new Set(ids)];
}

function discoveryEndpoint(configured: string | undefined, generationEndpoint: string, defaultGenerationEndpoint?: string): string {
  const generationWasOverridden = Boolean(defaultGenerationEndpoint && generationEndpoint !== defaultGenerationEndpoint);
  if (!generationWasOverridden && configured && /^https?:\/\//u.test(configured)) return configured;
  const url = new URL(generationEndpoint);
  if (!generationWasOverridden && configured) {
    url.pathname = configured.startsWith("/") ? configured : `/${configured}`;
    return url.toString();
  }
  url.pathname = url.pathname
    .replace(/\/chat\/completions\/?$/u, "/models")
    .replace(/\/responses\/?$/u, "/models")
    .replace(/\/interactions\/?$/u, "/models");
  return url.toString();
}
