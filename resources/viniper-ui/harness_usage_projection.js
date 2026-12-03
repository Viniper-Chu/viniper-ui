"use strict";

const USAGE_FIELDS = [
  ["input_tokens", "input"],
  ["output_tokens", "output"],
  ["cache_read_input_tokens", "cacheHitInput"],
  ["cache_creation_input_tokens", "cacheWriteInput"],
  ["reasoning_tokens", "reasoning"],
  ["tool_use_tokens", "toolUse"],
];

function nonNegativeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
}

function projectRunUsage(record) {
  if (!record?.runId || !record.sessionId || !record.usage) return null;
  const raw = record.usage;
  const usage = {};
  for (const [providerName, ledgerName] of USAGE_FIELDS) usage[providerName] = nonNegativeNumber(raw[ledgerName]);
  usage.input_tokens = Math.max(0, usage.input_tokens - usage.cache_read_input_tokens - usage.cache_creation_input_tokens);
  usage.total_tokens = nonNegativeNumber(raw.total) || Object.values(usage).reduce((sum, value) => sum + value, 0);
  if (typeof raw.promptMs === "number" && Number.isFinite(raw.promptMs) && raw.promptMs >= 0) {
    usage.prompt_ms = Math.round(raw.promptMs);
  }
  if (typeof raw.outputMs === "number" && Number.isFinite(raw.outputMs) && raw.outputMs >= 0) {
    usage.output_ms = Math.round(raw.outputMs);
  }
  const source = record.status === "reconciled" && raw.source === "provider" ? "provider" : "estimated";
  usage.source = source;
  return {
    type: "runtime.usage",
    session_id: record.sessionId,
    run_id: record.runId,
    status: String(record.status || "unreconciled"),
    source,
    usage,
  };
}

function usageProjectionSignature(event) {
  if (!event?.usage) return "";
  return JSON.stringify({
    run_id: String(event.run_id || ""),
    status: String(event.status || ""),
    source: String(event.source || ""),
    usage: event.usage,
  });
}

module.exports = { projectRunUsage, usageProjectionSignature };
