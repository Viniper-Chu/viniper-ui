import { LocalCompactionHistory, type LocalDeploymentContext } from "../../features/local-models/local-request-budget";
import { writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseLocalAgentPolicy } from "../../features/local-models/local-agent-policy";
import { isAbsolute, join } from "node:path";

export function localProfilePath(): string {
  return process.env.VINIPER_LOCAL_AGENT_PROFILE || join(homedir(), "本地模型", "开发维护", "server-profile.json");
}

export function loadLocalAgentPolicy(endpoint: string, path = localProfilePath()) {
  return parseLocalAgentPolicy(endpoint, () => readFileSync(path, "utf8"));
}

export function createNodeLocalDeployment() {
  return { loadPolicy: loadLocalAgentPolicy, capture, history: new LocalCompactionHistory() } satisfies LocalDeploymentContext;
}

/** Explicit, process-scoped acceptance capture. No headers, keys or request
 * bodies are collected; only a named synthetic prompt on a local deployment. */
function capture(local: boolean, prompt?: string) {
  const directory = process.env.VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY;
  const prefix = process.env.VINIPER_LOCAL_SSE_CAPTURE_PREFIX;
  if (!local || !directory || !isAbsolute(directory) || !prefix || !prompt?.startsWith(prefix)) return undefined;
  const startedAt = Date.now();
  const frames: Array<{ receivedAt: number; data: string }> = [];
  let bytes = 0, truncated = false;
  return {
    frame(data: string) {
      bytes += Buffer.byteLength(data);
      if (bytes <= 8 * 1024 * 1024) frames.push({ receivedAt: Date.now(), data });
      else truncated = true;
    },
    async finish(finishReason: string) {
      try {
        await writeFile(join(directory, `response-${startedAt}-${process.hrtime.bigint()}.json`), JSON.stringify({
          startedAt, completedAt: Date.now(), finishReason, truncated,
          settingsScope: "synthetic local acceptance; output frames only", frames,
        }), { mode: 0o600, flag: "wx" });
      } catch {
        process.emitWarning("未能保存本机验收的流式响应记录。", { code: "VINIPER_SSE_CAPTURE_FAILED" });
      }
    },
  };
}
