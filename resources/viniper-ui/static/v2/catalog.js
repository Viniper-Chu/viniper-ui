import { api, query } from "./api.js";

function endpoint(kind, sessionId, refreshSkills, historyFor) {
  if (kind === "goals") return "/api/goals?mode=viniper";
  if (kind === "schedules") return `/api/schedules?${query({history_for:historyFor})}`;
  const scope = { mode: "viniper", session_id: sessionId };
  if (kind === "skills" && refreshSkills) scope.refresh = "true";
  return `/api/${kind}?${query(scope)}`;
}

// A surface publishes each directory once, even when a background poll joins a navigation.
export function catalogReader(kinds, publish) {
  const pending = new Map();

  function readDirectory(kind, sessionId, refresh, historyFor) {
    const prior = pending.get(kind);
    const sameScope = prior && prior.sessionId === sessionId && prior.historyFor === historyFor;
    if (sameScope && !refresh) return prior.result;

    const controller = new AbortController();
    const entry = {sessionId, controller, historyFor};
    pending.set(kind, entry);
    entry.result = (async () => {
      let rows = null, complete = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
        const data = await api(endpoint(kind, sessionId, refresh, historyFor), {signal});
        if (Array.isArray(data[kind])) rows = data[kind];
        complete = data.complete !== false;
      } catch { /* Other directories remain usable. */ }
      if (pending.get(kind) !== entry) return entry.replacement || false;
      pending.delete(kind);
      publish(kind, rows, sessionId, complete);
      return rows !== null;
    })();
    if (prior) {
      if (sameScope) prior.replacement = entry.result;
      prior.controller.abort();
    }
    return entry.result;
  }

  return {
    invalidate() {
      for (const entry of pending.values()) entry.controller.abort();
      pending.clear();
    },
    read({sessionId = "", refresh = false, waitFor, only, historyFor = ""} = {}) {
      const sources = only ? [only] : kinds;
      const requests = sources.map(kind => readDirectory(kind, sessionId, refresh && (!waitFor || kind === waitFor),
        kind === "schedules" ? historyFor : undefined));
      const all = Promise.allSettled(requests);
      return requests[sources.indexOf(waitFor || only)] || all;
    },
  };
}
