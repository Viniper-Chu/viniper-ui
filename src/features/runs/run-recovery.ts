import type { IntentOrigin, RunSnapshot, RuntimeEvent, SessionSnapshot } from "../../core/contracts";
import { sessionAgentEngine } from "../../core/agent-engine-contracts";
import { engineScopedId } from "../../core/engine-identity";
import { newId } from "../../core/ids";

interface RecoveryRun {
  runId: string;
  text: string;
  origin: IntentOrigin;
  createdAt: number;
  phase: "queued" | "started" | "ended" | "stopping";
}

export function planRunRecovery(session: SessionSnapshot, policy: "fail" | "replay" | undefined, now: () => number) {
  const replay: RecoveryRun[] = [];
  const interrupted: Array<{event: RuntimeEvent; run: RunSnapshot}> = [];
  const engineId = sessionAgentEngine(session.engineId);
  for (const item of unfinishedRunEntries(session)) {
    if (item.phase === "started" && item.text.trim() && policy !== "fail") {
      replay.push(item);
      continue;
    }
    const timestamp = now();
    const runId = item.runId, sessionId = session.id;
    const identity = {id:engineScopedId(engineId, "event", newId("event")), engineId, sessionId,
      threadId:sessionId, turnId:runId, timestamp};
    const run = {runId, turnId:runId, engineId, sessionId, origin:item.origin, text:item.text,
      createdAt:item.createdAt, updatedAt:timestamp};
    if (item.phase === "stopping") {
      interrupted.push({event:{...identity, type:"run.cancelled", payload:{runId}}, run:{...run, status:"cancelled"}});
      continue;
    }
    const itemId = engineScopedId(engineId, "item", newId("activity"));
    const details = recoveryFailure[item.phase];
    const event: RuntimeEvent = {...identity, itemId, type:"run.failed", payload:{runId, reason:details.reason,
      activity:{id:itemId, itemId, engineId, sessionId, runId, kind:"error", status:"failed", createdAt:timestamp,
        title:details.title, detail:details.detail}}};
    interrupted.push({event, run:{...run, status:"failed"}});
  }
  return {replay, interrupted};
}

const recoveryFailure = {
  started: {reason:"interrupted_by_restart", title:"任务因重启中断", detail:"应用在任务完成前重新启动；本轮已中断，可重新发送。"},
  ended: {reason:"terminal_unconfirmed_after_restart", title:"上次运行的结束状态未确认", detail:"已保留上次运行的记录，请核对已有正文和工具结果。"},
  queued: {reason:"queued_admission_interrupted", title:"排队任务因重启中断", detail:"任务开始前应用已重启，请确认模型和工作目录后重新发送。"},
};

function unfinishedRunEntries(session: SessionSnapshot): RecoveryRun[] {
  const entries = new Map<string, RecoveryRun>();
  for (const event of session.events) {
    const payload = event.payload as Record<string, unknown>;
    const runId = event.turnId ?? payload?.runId;
    if (typeof runId !== "string") continue;
    if (event.type === "run.started" || (event.type === "run.queued" && payload.reason === "capacity")) {
      const origin = isIntentOrigin(payload.origin) ? payload.origin : { kind: "user" as const };
      entries.set(runId, {
        runId,
        phase: event.type === "run.started" ? "started" : "queued",
        text: typeof payload.inputText === "string" ? payload.inputText : "",
        origin,
        createdAt: event.timestamp,
      });
    } else if (event.type === "message.user") {
      const current = entries.get(runId);
      const message = payload.message as Record<string, unknown> | undefined;
      if (current && !current.text && typeof message?.text === "string") current.text = message.text;
    } else if (event.type === "interrupt.requested" || event.type === "message.cancelled") {
      const current = entries.get(runId);
      if (current) current.phase = "stopping";
    } else if (event.type === "message.completed" || event.type === "runtime.error") {
      const current = entries.get(runId);
      if (current && current.phase !== "stopping") current.phase = "ended";
    } else if (["run.completed", "run.cancelled", "run.failed"].includes(event.type)) {
      entries.delete(runId);
    }
  }
  const active = new Set(session.activeRunIds ?? (session.activeRunId ? [session.activeRunId] : []));
  return [...entries.values()].filter(entry => entry.phase !== "started" || !active.size || active.has(entry.runId));
}

function isIntentOrigin(value: unknown): value is IntentOrigin {
  return value !== null
    && typeof value === "object"
    && (value as { kind?: unknown }).kind !== undefined
    && ["user", "delegation", "scheduler"].includes(String((value as { kind: unknown }).kind));
}
