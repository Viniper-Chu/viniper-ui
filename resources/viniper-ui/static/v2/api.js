// Only the current read may publish a snapshot or report a load failure.
export function latestSnapshot() {
  let current = 0;
  return {
    invalidate() { current++; },
    async apply(request, project) {
      const revision = ++current;
      let value;
      try { value = await request; }
      catch (error) {
        if (revision === current) throw error;
        return;
      }
      if (revision === current) project(value);
    },
  };
}

export async function api(path, { method = "GET", body, signal } = {}) {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const result = await response
    .json()
    .catch(() => ({ detail: `请求失败 (${response.status})` }));
  if (!response.ok)
    throw Object.assign(new Error(
      typeof result.detail === "string"
        ? result.detail
        : result.error || `请求失败 (${response.status})`,
    ), {status:response.status, current:result.current ?? result.current_content});
  return result;
}
export const query = (values) =>
  new URLSearchParams(
    Object.entries(values).filter(([, v]) => v !== undefined && v !== null),
  ).toString();
export const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
export const timeLabel = (seconds) => {
  const n = Math.max(0, Math.floor(Number(seconds) || 0));
  return n < 60 ? `${n} 秒` : `${Math.floor(n / 60)} 分 ${n % 60} 秒`;
};
export const state = {
  view: "chat",
  status: null,
  session: null,
  openingSession: false,
  sessions: [],
  runs: new Map(),
  submissions: new Set(),
  guidanceRequests: new Set(),
  drafts: new Map(),
  attachments: [],
  mode: "execute",
  model: "",
  reasoning: null,
  workdir: "",
  skills: [],
  plugins: [],
  goals: [],
  schedules: [],
  selectedSkills: [],
};

export function composerContextUsage() {
  const run = state.runs.get(state.session?.session_id);
  const saved = state.session?.context_usage;
  const matchesSelection = saved && (!saved.model || saved.model === state.model || state.session?.discussion);
  const current = run?.active && run.usage ? run.usage : matchesSelection ? saved : undefined;
  if (current) return {...current,
    used_tokens: current.source === "unavailable" ? undefined : current.used_tokens,
    context_limit: current.context_limit || undefined,
  };
  const model = state.status?.models?.find(item => item.id === state.model);
  return {source: "unavailable", context_limit: model?.context_window || undefined};
}
