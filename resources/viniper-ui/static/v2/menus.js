import { effortControl } from "./effort.js";
import { state, escape, api, composerContextUsage } from "./api.js";
import { icon } from "./icons.js";
const box = () => document.querySelector("#popover");
let opener = null;
export function closeMenu() {
  box().hidden = true;
  opener?.setAttribute("aria-expanded", "false");
  opener = null;
}
export function showMenu(button, html, { kind = "default" } = {}) {
  if (opener === button && !box().hidden) {
    closeMenu();
    return;
  }
  closeMenu();
  opener = button;
  button.setAttribute("aria-expanded", "true");
  box().dataset.kind = kind;
  if (kind === "session") box().setAttribute("role", "menu");
  else box().removeAttribute("role");
  box().innerHTML = html;
  box().hidden = false;
  positionMenu();
  box().querySelector("button")?.focus({ preventScroll: true });
}
function positionMenu() {
  if (!opener) return;
  const r = opener.getBoundingClientRect(),
    p = box();
  p.style.maxHeight = `${Math.max(120, Math.max(r.top - 20, innerHeight - r.bottom - 20))}px`;
  const left = Math.max(12, Math.min(r.left, innerWidth - p.offsetWidth - 12));
  const availableBelow = innerHeight - r.bottom - 12;
  const top =
    availableBelow >= p.offsetHeight
      ? r.bottom + 8
      : Math.max(12, r.top - p.offsetHeight - 8);
  Object.assign(p.style, { left: `${left}px`, top: `${top}px` });
  p.dataset.placement = top < r.top ? "above" : "below";
}
export function option({
  label,
  detail = "",
  image = "",
  action = "",
  value = "",
  checked = false,
  danger = false,
  disabled = false,
}) {
  const selection = ["mode", "model"].includes(action);
  const hints = {
    attach: "选择题图或其他本地文件", plan: "查看当前会话的任务计划", "open-project": "在系统中打开此会话的工作目录",
    rename: "修改此会话的名称", "delete-session": "移除此会话的聊天记录", "new-chat": "开始新会话  ⌘K",
  };
  let hint = hints[action] || detail || label;
  if (action === "model") hint = checked ? "当前模型：" + label : "切换到 " + label;
  if (action === "mode") hint = checked ? "退出" + label : detail;
  if (disabled) hint = action === "mode" ? "当前任务结束后可切换模式" : detail || "创建会话后可使用此操作";
  return `<button data-hint="${escape(hint)}" class="menu-option${danger ? " danger" : ""}" data-menu-action="${action}" data-value="${escape(value)}" role="${selection ? "menuitemradio" : "menuitem"}" ${selection ? `aria-checked="${checked}"` : ""} ${disabled ? "disabled" : ""}>${icon(image || "plugin")}<span class="option-copy"><strong>${escape(label)}</strong>${detail ? `<small>${escape(detail)}</small>` : ""}</span>${checked ? icon("check") : ""}</button>`;
}
export function sessionMenuContent(session) {
  const id = session?.id || session?.session_id || "";
  const active = Boolean(state.runs.get(id)?.active || session?.active_run?.active);
  return option({ label: "重命名会话", image: "edit", action: "rename", value: id, disabled: !id }) +
    option({ label: session?.pinned ? "取消置顶" : "置顶会话", image: "pin", action: "pin-session", value: id, disabled: !id }) +
    '<div class="menu-separator"></div>' +
    option({ label: "删除会话", detail: active ? "请先停止正在运行的任务" : "", image: "trash", action: "delete-session", value: id, danger: true, disabled: !id || active });
}
function contextDetails(u) {
  const lastTurnUsage = (state.session?.messages || []).findLast(m => m?.role === "assistant" && m?.turn_usage)?.turn_usage;
  const cacheRead = Number(lastTurnUsage?.cache_read_tokens || 0);
  const hitPct = lastTurnUsage?.cache_hit_ratio != null
    ? Math.round(Number(lastTurnUsage.cache_hit_ratio) * 100)
    : 0;
  const promptMs = Number(lastTurnUsage?.prompt_ms || 0);
  const perfLines = [];
  if (state.session?.discussion && u.model && u.source === "real") perfLines.push(`计数模型：${u.model}`);
  if (u.storage_pending) perfLines.push("本次读数尚未保存");
  if (cacheRead > 0) perfLines.push(`最近缓存命中：${cacheRead.toLocaleString("zh-CN")} tokens（${hitPct}%）`);
  if (promptMs > 0) perfLines.push(`最近预填充耗时：${(promptMs / 1000).toFixed(1)} 秒`);
  const perfHtml = perfLines.length ? `<br>${escape(perfLines.join(" · "))}` : "";
  return `<div class="context-details"><strong>上下文窗口</strong><p>${u.used_tokens ?? "—"} / ${u.context_limit ?? "—"} tokens</p><small>${escape(u.source === "estimated" ? "按已有用量估算" : u.source === "real" ? "按实际模型输入计数" : "等待模型用量回执")}${perfHtml}</small></div>`;
}

export function syncContextControl() {
  const usage = composerContextUsage();
  const button = document.querySelector("#context-button");
  const known = Number.isFinite(usage.used_tokens) && usage.context_limit > 0;
  const ratio = known ? Math.min(1, Math.max(0, usage.used_tokens / usage.context_limit)) : 0;
  document.querySelector("#context-progress").style.strokeDashoffset = 53.407 * (1 - ratio);
  button.dataset.hint = known
    ? `上下文${usage.source === "estimated" ? "约" : " "}${Math.round(ratio * 100)}% · ${usage.used_tokens} / ${usage.context_limit}`
    : "查看上下文用量和容量";
  if (opener === button && !box().hidden) {
    const html = contextDetails(usage);
    if (box().innerHTML !== html) {
      box().innerHTML = html;
      positionMenu();
    }
  }
}

export function menuContent(kind) {
  const active = Boolean(
    state.runs.get(state.session?.session_id)?.active ||
      state.session?.active_run?.active,
  );
  if (kind === "add")
    return (
      option({
        label: "添加附件",
        image: "plus",
        action: "attach",
      }) +
      '<div class="menu-separator"></div>' +
      option({
        label: "规划模式",
        detail: "只读调研，确认后执行",
        image: "plan",
        action: "mode",
        value: "plan",
        checked: state.mode === "plan",
        disabled: active,
      }) +
      option({
        label: "目标模式",
        detail: "跨轮次推进，可随时暂停",
        image: "target",
        action: "mode",
        value: "goal",
        checked: state.mode === "goal",
        disabled: active,
      }) +
      '<div class="menu-separator"></div>' +
      option({ label: "新建群聊", image: "discussion", action: "new-discussion" }) +
      option({ label: "选择技能或插件", image: "plugin", action: "extensions" })
    );
  if (kind === "model") {
    const model = state.status?.models?.find(item => item.id === state.model);
    return (
      "<h3>模型</h3>" +
      (state.status?.models || [])
        .map((m) => {
          const id = m.id || m.value || m.model;
          return option({
            label: m.label || m.name || id,
            detail: m.description || "",
            image: "model",
            action: "model",
            value: id,
            checked: state.model === id,
          });
        })
        .join("") +
      effortControl(model, state.reasoning) + '<div class="menu-separator"></div>' + option({ label: "模型连接设置", image: "settings", action: "connection-settings" })
    );
  }
  if (kind === "context") return contextDetails(composerContextUsage());
  return (
    option({ label: "选择工作目录", image: "folder", action: "project" }) +
    option({ label: "查看任务计划", image: "plan", action: "plan" }) +
    option({
      label: "打开工作目录",
      image: "external",
      action: "open-project",
    }) +
    option({ label: "新建会话", image: "plus", action: "new-chat" }) +
    '<div class="menu-separator"></div>' +
    sessionMenuContent(state.session)
  );
}
window.addEventListener("resize", closeMenu);
document.addEventListener("pointerdown", (event) => {
  if (
    !box().hidden &&
    !box().contains(event.target) &&
    !opener?.contains(event.target)
  )
    closeMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !box().hidden) {
    const trigger = opener;
    closeMenu();
    trigger?.focus({ preventScroll: true });
  }
  if (event.key === "Tab" && !box().hidden && !box().querySelector(".effort-control")) closeMenu();
  if (!box().hidden && ["ArrowDown", "ArrowUp"].includes(event.key)) {
    event.preventDefault();
    const list = [...box().querySelectorAll("button:not(:disabled)")];
    const index = list.indexOf(document.activeElement);
    list[
      (index + (event.key === "ArrowDown" ? 1 : -1) + list.length) % list.length
    ]?.focus();
  }
});

document.addEventListener("focusout", event => {
  if (box().contains(event.target) && event.relatedTarget && !box().contains(event.relatedTarget)) closeMenu();
});
