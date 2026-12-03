import { REASONING_LEVELS } from "../../core/reasoning-levels";
import { isLoopbackHostname } from "../../core/loopback";
import { ProviderRequest } from "../../core/provider-contracts";
import { AgentIterationLimit } from "../../core/contracts";

const defaults = require("../../core/local-deployment-defaults.json") as {
  default_effort: string; budget_tokens: Record<string, number>;
};

export interface LocalAgentPolicy {
  endpoint: string;
  model: string;
  contextTokens: number;
  compactAtTokens: number;
  outputTokens: number;
  maxIterations: AgentIterationLimit;
  defaultReasoning: string;
  reasoningBudgets: Record<string, number>;
  nativeEfforts?: string[];
  nativeEffortAliases?: Record<string, string>;
  nativeEffortInTemplate?: boolean;
  templateKwargs?: Record<string, unknown>;
  reasoningBudgetMessage?: string;
  templateEfforts?: Record<string, string>;
  parallelToolCalls: boolean;
  structuredToolsJson: boolean;
  proofFirstJson?: boolean;
  helperRevision: string;
  visionEnabled: boolean;
  visionMaxTokens?: number;
  mathOutputGuidance?: string;
  animatedSvgChunkTokens?: number;
  preserveReasoningHistory?: boolean;
  thinkingSampling?: { temperature?: number; top_p?: number; top_k?: number };
}

/** Read only the matching local deployment's public contract, never credentials. */
export function parseLocalAgentPolicy(endpoint: string, readContract: () => string): LocalAgentPolicy | undefined {
  try {
    const requested = deploymentEndpoint(endpoint);
    if (!requested) return undefined;
    const contract = JSON.parse(readContract());
    if (!contract.endpoint || requested !== deploymentEndpoint(contract.endpoint)) return undefined;
    const positive = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0;
    if (![contract.context_tokens, contract.compaction_trigger_tokens, contract.output_limit].every(positive)
      || !(contract.max_iterations === "unlimited" || positive(contract.max_iterations))
      || typeof contract.api_model !== "string" || !contract.api_model.trim()) return undefined;
    const chunkTokens = contract.task_profiles?.animated_svg?.target_chunk_tokens;
    const control = contract.thinking_control ?? {};
    if (typeof control !== "object" || Array.isArray(control)
      || (control.default != null && typeof control.default !== "string")) return undefined;
    const budgets = control.budget_tokens ?? defaults.budget_tokens;
    if (typeof budgets !== "object" || Array.isArray(budgets)) return undefined;
    let nativeEfforts: string[] | undefined;
    const nativeEffortAliases: Record<string, string> = {};
    if (control?.protocol === "reasoning_effort") {
      nativeEfforts = REASONING_LEVELS.filter(level =>
        Array.isArray(control.supported_efforts) && control.supported_efforts.includes(level));
      const aliases = control.effort_aliases;
      if (aliases && typeof aliases === "object" && !Array.isArray(aliases)) {
        for (const level of nativeEfforts) {
          const target = aliases[level];
          if (nativeEfforts.includes(target) && !Object.hasOwn(aliases, target)) nativeEffortAliases[level] = target;
        }
        nativeEfforts = nativeEfforts.filter(level => !Object.hasOwn(nativeEffortAliases, level));
      }
      if (!nativeEfforts.length) return undefined;
    }
    const nativeEffortInTemplate = Boolean(nativeEfforts && control.wire_parameter === "chat_template_kwargs.reasoning_effort");
    const requestedDefault = control?.default === "off" ? "none" : (nativeEffortAliases[control?.default] ?? control?.default ?? defaults.default_effort);
    const efforts = nativeEfforts ?? REASONING_LEVELS.filter(level =>
      level === "none" || positive(budgets[level] ?? (level === "high" ? budgets.high_and_above : 0)));
    return {
      endpoint: requested, model: contract.api_model,
      contextTokens: contract.context_tokens, compactAtTokens: contract.compaction_trigger_tokens,
      outputTokens: contract.output_limit, maxIterations: contract.max_iterations,
      animatedSvgChunkTokens: positive(chunkTokens) && chunkTokens < contract.output_limit ? chunkTokens : undefined,
      defaultReasoning: efforts.includes(requestedDefault) ? requestedDefault : (nativeEfforts?.[0] ?? efforts.at(-1)!),
      nativeEfforts, nativeEffortAliases, nativeEffortInTemplate,
      templateKwargs: nativeEffortInTemplate && contract.chat_template_kwargs && typeof contract.chat_template_kwargs === "object"
        && !Array.isArray(contract.chat_template_kwargs) ? contract.chat_template_kwargs : undefined,
      reasoningBudgets: { ...budgets },
      templateEfforts: contract.thinking_control?.template_effort,
      reasoningBudgetMessage: typeof contract.thinking_control?.budget_message === "string" ? contract.thinking_control.budget_message : undefined,
      parallelToolCalls: contract.parallel_tool_calls === true,
      structuredToolsJson: contract.structured_tools_json === true,
      proofFirstJson: contract.proof_first_json === true,
      helperRevision: String(contract.helper_revision ?? "unavailable"),
      visionEnabled: contract.vision?.enabled === true,
      visionMaxTokens: positive(contract.vision?.image_max_tokens) ? contract.vision.image_max_tokens : undefined,
      mathOutputGuidance: typeof contract.math_output_guidance === "string" ? contract.math_output_guidance : undefined,
      preserveReasoningHistory: contract.preserve_reasoning_history === true
        || (contract.preserve_reasoning_history !== false && Boolean(nativeEffortInTemplate)),
      thinkingSampling: contract.thinking_sampling ? Object.fromEntries(["temperature", "top_p", "top_k"]
        .filter((key) => typeof contract.thinking_sampling[key] === "number")
        .map((key) => [key, contract.thinking_sampling[key]])) : undefined,
    };
  } catch { return undefined; }
}

export function localRequestOverrides(request: ProviderRequest, policy?: LocalAgentPolicy, body: Record<string, unknown> = {}): Record<string, unknown> {
  if (!policy || request.selectedModel !== policy.model) return body;
  const selected = request.reasoning === "off" ? "none" : request.reasoning;
  const requested = selected && (policy.nativeEffortAliases?.[selected] ?? selected);
  const effort = !requested || (policy.nativeEfforts && !policy.nativeEfforts.includes(requested))
    ? policy.defaultReasoning : requested;
  const thinking = !["off", "none"].includes(effort.toLowerCase());
  const user = [...request.history].reverse().find((entry) => entry.role === "user");
  const text = request.currentUserText ?? user?.items.filter((item) => item.type === "text").map((item) => item.text).join("\n") ?? "";
  const json = requestsStrictJsonObject(text) && (!request.tools.length || policy.structuredToolsJson);
  const proofFirst = json && !request.tools.length && policy.proofFirstJson === true && requestsProofFieldFirst(text);
  const template = body.chat_template_kwargs as Record<string, unknown> | undefined;
  const result: Record<string, unknown> = {
    ...body,
    cache_prompt: true,
    max_tokens: policy.outputTokens,
    parallel_tool_calls: policy.parallelToolCalls,
    ...(thinking && policy.thinkingSampling ? policy.thinkingSampling : {}),
    ...(json ? { response_format: proofFirst ? { type: "json_schema", json_schema: {
      name: "proof_before_fields", schema: { type: "object", properties: { proof: {} }, required: ["proof"], additionalProperties: true },
    } } : { type: "json_object" } } : {}),
  };
  if (policy.nativeEffortInTemplate) {
    // Some llama.cpp forks give the top-level effort precedence, even for "none".
    delete result.reasoning_effort;
    result.chat_template_kwargs = { ...policy.templateKwargs, ...template, reasoning_effort: effort };
  } else if (policy.nativeEfforts) {
    result.reasoning_effort = effort;
  } else {
    result.reasoning_effort = thinking ? (policy.templateEfforts?.[effort] ?? effort) : "none";
    result.reasoning_budget_tokens = thinking ? policy.reasoningBudgets[effort] ?? policy.reasoningBudgets.high_and_above : 0;
    if (thinking && policy.reasoningBudgetMessage) result.reasoning_budget_message = policy.reasoningBudgetMessage;
    result.reasoning_format = "deepseek";
    result.chat_template_kwargs = { ...template, enable_thinking: thinking };
  }
  return result;
}

export function requestsStrictJsonObject(text: string): boolean {
  const prose = text.split("<runtime_context>", 1)[0].replace(/```[\s\S]*?```|`[^`]*`|"[^"\n]*"|“[^”]*”|'[^'\n]*'|^\s*>[^\n]*/gmu, " ");
  return /(?:返回|输出)\s*(?:一个\s*)?严格\s*JSON\s*(?:对象|[，,])|\b(?:return|output)\s+(?:a\s+)?strict\s+JSON\s+object/iu.test(prose)
    && !/JSON\s*(?:数组|array)/iu.test(prose);
}

/** Match only an explicitly requested proof field, preserving user field order. */
export function requestsProofFieldFirst(text: string): boolean {
  if (!requestsStrictJsonObject(text)) return false;
  const prose = text.split("<runtime_context>", 1)[0].replace(/```[\s\S]*?```|`[^`]*`|"[^"\n]*"|“[^”]*”|'[^'\n]*'|^\s*>[^\n]*/gmu, " ");
  if (/顺序|次序|开头|结尾|最前|末尾|最后|放在|置于|排在|子对象|嵌套|内层|\b(?:order|first|last|before|after|nested)\b|先.{0,20}(?:字段|键)|(?:字段|键).{0,20}先/iu.test(prose)) return false;
  if (/(?:不要(?:包含)?|不(?:包含|需要|含)|禁止|不能(?:包含)?|排除)\s*proof\b/u.test(prose)) return false;
  const declarations = [
    ...prose.matchAll(/(?:只有|顶层(?:仅)?(?:包含|含))\s*([A-Za-z0-9_、,\s和与及]+?)(?:[一二两三四五六七八九十0-9]+个)?(?:键|字段)/gu),
    ...prose.matchAll(/(?:^|[。；，,])\s*(?:顶层)?(?:键|字段)(?:为|是)\s*([A-Za-z0-9_、,\s和与及]+)(?=[。；\n]|$)/gu),
  ];
  return declarations.length === 1 && /\bproof\b/u.test(declarations[0][1]) && /证明|推导|解|计算|方程|函数|不等式/u.test(prose);
}

function deploymentEndpoint(endpoint: string): string | undefined {
  const url = new URL(endpoint);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !isLoopbackHostname(url.hostname)
    || url.username || url.password || url.search || url.hash) return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/u, "").replace(/\/chat\/completions$/u, "").replace(/\/+$/u, "")}`;
}
