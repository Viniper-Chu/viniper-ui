/* Transport and render scheduling have no knowledge of modes, DOM, or credentials. */
(function (root) {
  "use strict";

  const { readEventFrames } = typeof module === "object" && module.exports ? require("./sse-framing.js") : root.ViniperEventStream;

  async function readJsonEvents(body, onEvent, onReader) {
    for await (const { data } of readEventFrames(body, { onReader, maxCharacters: 8 * 1024 * 1024 })) {
      if (data !== "[DONE]") onEvent(JSON.parse(data));
    }
  }

  const runPath = sessionId => `/api/runs/${encodeURIComponent(sessionId)}`;

  async function startRun(fetcher, sessionId, payload) {
    const response = await fetcher(runPath(sessionId), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "发送失败");
    }
    return response;
  }

  // Reconnect by reading the retained stream. Only startRun can submit input.
  function resumeRun(fetcher, sessionId, runId, afterSequence) {
    const query = new URLSearchParams();
    if (runId != null) query.set("run_id", runId);
    if (afterSequence != null) query.set("after_sequence", String(afterSequence));
    return fetcher(`${runPath(sessionId)}/events?${query}`, { method: "GET", cache: "no-store" });
  }

  async function confirmRunState(fetcher, sessionId, runId) {
    const response = await fetcher(runPath(sessionId), { cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Agent state unavailable: ${response.status}`);
    const data = await response.json();
    if (!data.ok) throw new Error("Agent state unavailable");
    if (!data.run || data.run.run_id !== runId) return { kind: "replaced" };
    if (data.run.terminal === true && data.run.active === false) return { kind: "terminal", run: data.run };
    if (data.run.active === true) return { kind: "active", run: data.run };
    throw new Error("Agent state is indeterminate");
  }

  function createRenderScheduler(schedule = (callback) => setTimeout(callback, 32), cancel = clearTimeout) {
    const pending = new Map();
    function flush(key) {
      const entry = pending.get(key);
      if (!entry) return;
      pending.delete(key);
      cancel(entry.timer);
      entry.render();
    }
    return {
      schedule(key, render) {
        if (pending.has(key)) { pending.get(key).render = render; return; }
        const entry = { render, timer: null };
        pending.set(key, entry);
        entry.timer = schedule(() => flush(key));
      },
      flush,
      cancel(key) {
        const entry = pending.get(key);
        if (entry) cancel(entry.timer);
        pending.delete(key);
      },
    };
  }

  const api = Object.freeze({ readJsonEvents, startRun, resumeRun, confirmRunState, createRenderScheduler });
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AgentStream = api;
})(globalThis);
