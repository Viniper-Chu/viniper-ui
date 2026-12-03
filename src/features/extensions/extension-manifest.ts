import type { ManagedExtensionManifestV1 } from "../../core/extension-contracts";

export function validateManifest(value: unknown): ManagedExtensionManifestV1 {
  if (!value || typeof value !== "object") throw new Error("EXTENSION_MANIFEST_INVALID");
  const candidate = value as Record<string, unknown>;
  const stringFields = ["id", "name", "version", "kind", "source"];
  if (candidate.manifestVersion !== 1 || stringFields.some((field) => typeof candidate[field] !== "string")) {
    throw new Error("EXTENSION_MANIFEST_INVALID");
  }
  if (!["skill", "mcp", "executable-plugin"].includes(candidate.kind as string)) {
    throw new Error("EXTENSION_KIND_INVALID");
  }
  if (!["built-in", "official", "community", "custom", "local", "marketplace-fixture"].includes(candidate.source as string)) {
    throw new Error("EXTENSION_SOURCE_KIND_INVALID");
  }
  const capabilities = candidate.capabilities;
  if (!Array.isArray(capabilities) || capabilities.some((item) => typeof item !== "string")) {
    throw new Error("EXTENSION_CAPABILITIES_INVALID");
  }
  const tools = candidate.tools ?? [];
  if (!Array.isArray(tools) || tools.some((item) => typeof item !== "string")) {
    throw new Error("EXTENSION_TOOLS_INVALID");
  }
  const entry = candidate.entry;
  if (entry !== undefined && typeof entry !== "string") throw new Error("EXTENSION_ENTRY_INVALID");
  if (candidate.kind === "executable-plugin" && typeof entry !== "string") throw new Error("EXTENSION_ENTRY_REQUIRED");
  return {
    manifestVersion: 1,
    id: candidate.id as string,
    name: candidate.name as string,
    version: candidate.version as string,
    kind: candidate.kind as ManagedExtensionManifestV1["kind"],
    source: candidate.source as ManagedExtensionManifestV1["source"],
    capabilities: [...capabilities] as string[],
    tools: [...tools] as string[],
    ...(entry ? { entry } : {}),
    ...(typeof candidate.mcpEndpoint === "string" ? { mcpEndpoint: candidate.mcpEndpoint } : {}),
  };
}
