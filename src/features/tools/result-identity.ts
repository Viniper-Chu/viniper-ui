import type { ProviderToolCallItem, ProviderToolResultItem } from "../../core/provider-contracts";

export function toolResultFingerprint(call: ProviderToolCallItem, result: ProviderToolResultItem): string {
  let content = result.content.replace(/中间内容已存入受管产物 [^，]+，可按范围续读/gu, "中间内容已存入受管产物，可按范围续读");
  try {
    const value = JSON.parse(content);
    if (call.name === "terminal.run") {
      content = stableJson({ ok: value.ok, status: value.status, exitCode: value.exitCode,
        stdout: value.stdout?.preview, stderr: value.stderr?.preview, error: value.error });
    } else if (call.name === "file.image.analyze") {
      content = stableJson({ ok: value.ok, path: value.path, text: value.text, error: value.error });
    }
  } catch { /* Plain text and spilled receipts retain their actual content. */ }
  return `${call.name}:${stableJson(call.arguments)}:${content}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
