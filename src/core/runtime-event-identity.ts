import type { RuntimeEvent, RuntimeEventType } from "./contracts";
import type { AgentEngineId } from "./agent-engine-contracts";
import { engineScopeOf, engineScopedId } from "./engine-identity";

export function normalizeRuntimeEvent(event: RuntimeEvent, engineId: AgentEngineId, sessionId: string): RuntimeEvent {
  const turnId = event.turnId ?? runIdFromEventPayload(event.payload);
  const rawItemId = event.itemId ?? itemIdFromEvent(event.type, event.payload);
  const itemId = rawItemId
    ? engineScopeOf(rawItemId) ? rawItemId : engineScopedId(engineId, "item", rawItemId)
    : undefined;
  return {
    ...event,
    engineId: event.engineId ?? engineId,
    sessionId,
    threadId: event.threadId ?? sessionId,
    ...(turnId ? { turnId } : {}),
    ...(itemId ? { itemId } : {}),
  };
}

export function runIdFromEventPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const runId = (payload as Record<string, unknown>).runId;
  return typeof runId === "string" && runId ? runId : undefined;
}

function itemIdFromEvent(type: RuntimeEventType, payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const value = payload as Record<string, unknown>;
  const message = value.message && typeof value.message === "object" ? value.message as Record<string, unknown> : undefined;
  const candidate = value.activityId ?? value.messageId ?? value.approvalId ?? value.itemId ?? value.id ?? message?.id;
  if (typeof candidate === "string" && candidate) return candidate;
  if (["plan.updated", "turn.diff.updated", "turn.usage.updated", "runtime.error"].includes(type)) {
    const runId = runIdFromEventPayload(payload);
    return runId ? `${type}:${runId}` : undefined;
  }
  return undefined;
}
