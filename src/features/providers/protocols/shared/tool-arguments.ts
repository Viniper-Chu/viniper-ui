import type { ProviderToolCallItem } from "../../../../core/provider-contracts";

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // The caller decides how its protocol can recover.
  }
  return undefined;
}

// Some streams open a tool block with {} before sending its actual arguments.
export function initialToolArguments(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) return "";
  return JSON.stringify(value);
}

type ToolArguments = Pick<ProviderToolCallItem, "arguments" | "argumentsError">;

export function decodeToolArguments(text: string): ToolArguments {
  const parsed = parseObject(text || "{}");
  return parsed ? { arguments: parsed } : { arguments: {}, argumentsError: "invalid-json" };
}

export function replayToolArguments(item: ProviderToolCallItem): string {
  return parseObject(item.argumentsText) ? item.argumentsText : JSON.stringify(item.arguments);
}
