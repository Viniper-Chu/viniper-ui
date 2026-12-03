import { api, escape, latestSnapshot, state } from "./api.js";
import { icon } from "./icons.js";

const queues = new Map();

function sessionQueue(sid) {
  if (!queues.has(sid)) queues.set(sid, { items: [], error: "", reads: latestSnapshot() });
  return queues.get(sid);
}

function queueRow(item) {
  const id = escape(item.id);
  const sending = item.status === "dispatching";
  const uncertain = item.status === "unconfirmed";
  const status = sending ? "正在发送" : uncertain ? "待核对" : item.status === "paused" ? "等待下一轮" : "";
  const retry = uncertain ? `<button class="icon-button" data-retry-queue="${id}" aria-label="核对后重新排队" data-hint="核对会话后重新排队，在下一次任务结束时发送">${icon("refresh")}</button>` : "";
  const remove = sending ? "" : `<button class="icon-button" data-cancel-queue="${id}" aria-label="移除待发送消息">${icon("close")}</button>`;
  return `<div class="queued-message" data-queue-id="${id}"><span>${escape(item.text)}</span>${status ? `<small>${status}</small>` : ""}${retry}${remove}</div>`;
}

export function renderQueue(sid) {
  if (typeof document === "undefined") return;
  const box = document.querySelector("#queue");
  if (!box) return;
  const queue = queues.get(sid);
  const html = queue?.error
    ? `<div class="queue-error" role="status">${escape(queue.error)}</div>`
    : (queue?.items || []).map(queueRow).join("");
  if (box._markup !== html) {
    box.innerHTML = html;
    box._markup = html;
  }
  box.hidden = !html;
}

function renderIfVisible(sid) {
  if (state.session?.session_id === sid) renderQueue(sid);
}

export function forgetQueue(sid) {
  queues.get(sid)?.reads.invalidate();
  queues.delete(sid);
}

export async function refreshQueue(sid) {
  if (!sid) return;
  const queue = sessionQueue(sid);
  try {
    await queue.reads.apply(api(`/api/runs/${encodeURIComponent(sid)}/queue`), result => {
      queue.items = result.items || result.queue || [];
      queue.error = "";
      renderIfVisible(sid);
    });
  } catch (error) {
    queue.error = error.message;
    renderIfVisible(sid);
  }
}

export function projectQueueEvent(sid, event) {
  if (!sid) return;
  const queue = sessionQueue(sid);
  queue.reads.invalidate();
  if (event.type === "queue_error") {
    queue.error = event.content || "待发送消息保存失败。";
  } else if (event.type === "queue_removed") {
    queue.items = queue.items.filter(item => item.id !== event.item_id);
    queue.error = "";
  } else if (event.type === "queue_dispatch" && event.item?.id) {
    const row = { ...event.item, status: "dispatching" };
    const exists = queue.items.some(item => item.id === row.id);
    queue.items = exists ? queue.items.map(item => item.id === row.id ? row : item) : [row, ...queue.items];
    queue.error = "";
  }
  renderIfVisible(sid);
}

export async function changeQueuedItem(sid, id, retry) {
  const path = `/api/runs/${encodeURIComponent(sid)}/queue/${encodeURIComponent(id)}`;
  if (retry) {
    await api(path + "/retry", { method: "POST" });
  } else {
    await api(path, { method: "DELETE" });
    projectQueueEvent(sid, { type: "queue_removed", item_id: id });
  }
  await refreshQueue(sid);
}
