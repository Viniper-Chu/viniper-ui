import { attachmentLinks } from "./file-actions.js";
import { catalogReader } from "./catalog.js";
import { captureListPosition, restoreListPosition } from "./list-position.js";
import { state, api, escape } from "./api.js";
import { icon } from "./icons.js";
import { ui } from "./ui.js";
const $ = selector => document.querySelector(selector);
const statusLabel = {
  active: "进行中",
  running: "进行中",
  complete: "已完成",
  completed: "已完成",
  paused: "已暂停",
  blocked: "待继续",
  waiting: "等待处理",
  failed: "失败",
  budget_limited: "达到预算",
  scheduled: "已启用",
  disabled: "已暂停",
};
const registrationStates = new Map([
  ["pending-registration", {label:"待登记", retry:"重试登记", notice:"创建请求已保存，定时任务待登记"}],
  ["registration-unknown", {label:"待核对", retry:"核对登记", notice:"创建请求已保存，登记结果待核对"}],
  ["pending-removal", {label:"待移除", notice:"移除请求已保存，结果待核对"}],
]);
const taskCatalogs = ["goals", "schedules"];
const taskReader = catalogReader(taskCatalogs, (kind, rows, _sessionId, complete) => {
  if (rows) state[kind] = rows;
  taskLoads[kind] = rows ? (complete ? "ready" : "partial") : "error";
  renderTasks();
});
export function loadTasks(waitFor, refresh = false) {
  for (const kind of taskCatalogs) taskLoads[kind] ||= "loading";
  renderTasks();
  const historyFor = selected?.kind === "schedules" ? selected.id : "";
  return taskReader.read({waitFor, refresh, historyFor});
}
const taskLoads = {};
const changingSchedules = new Set();
let taskFilter = "all";
export function selectTaskFilter(value) {
  taskFilter = value;
  renderTasks();
}
function taskState(task, goal) {
  if (!goal) {
    const special = registrationStates.get(task.status)?.label || { "project-invalid": "会话不可用", "waiting-permission": "等待授权", "overlap-pending": "等待会话空闲", "imported-timezone": "待核对时区" }[task.status];
    if (special || task.last_error) return ["attention", special || "执行出错"];
    return task.enabled ? ["open", "已启用"] : ["attention", "已暂停"];
  }
  const status = task.runtime_status || task.status;
  if (task.session_available === false && !["complete", "completed"].includes(status)) return ["attention", "会话已移除"];
  const group = ["complete", "completed"].includes(status) ? "closed" : ["active", "running"].includes(status) ? "open" : "attention";
  return [group, statusLabel[status] || status || "待处理"];
}
const schedulePresets = new Map([
  ["0 9 * * 1-5", "工作日 09:00"], ["0 20 * * *", "每天 20:00"], ["0 9 * * 1", "每周一 09:00"],
]);

function nextRun(task) {
  if (!task.enabled || !Number.isFinite(task.nextRunAt)) return "";
  const zone = task.schedule?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    const formatted = new Intl.DateTimeFormat("zh-CN", {timeZone: zone, month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit", hour12:false}).format(task.nextRunAt);
    return `下次 ${formatted}（${zone === "Asia/Shanghai" ? "上海时间" : zone}）`;
  } catch { return ""; }
}


let selected = null, editor = null, saving = false;
let listPosition = null, detailTop = 0;
function record() {
  return selected && state[selected.kind].find(item => item.id === selected.id);
}

function rowSelector(kind, id) {
  return `[data-record-kind="${kind}"][data-record-id="${CSS.escape(id)}"]`;
}

function rememberList(selector) {
  const row = $(selector);
  const container = row?.closest(".routine-row") || row;
  const sibling = container?.nextElementSibling || container?.previousElementSibling;
  const adjacent = sibling?.matches("[data-record-id]") ? sibling : sibling?.querySelector("[data-record-id]");
  const neighbor = adjacent?.dataset.recordId ? rowSelector(adjacent.dataset.recordKind, adjacent.dataset.recordId) : "";
  listPosition = captureListPosition($("#tasks-view"), selector, neighbor);
}

function surface(id) {
  for (const name of ["task-catalog","task-detail","task-editor"]) $("#" + name).hidden = name !== id;
}

export function backToTasks() {
  if (saving) return;
  surface("task-catalog");
  selected = editor = null;
  renderTasks();
  restoreListPosition($("#tasks-view"), listPosition, $("#task-search"));
}

function cadence(job) {
  const pattern = job.schedule || {};
  const cron = job.cron || job.cronExpression || pattern.expression;
  if (cron) {
    if (schedulePresets.has(cron)) return schedulePresets.get(cron);
    const parts = cron.trim().split(/\s+/);
    const [minute,hour,day,month,week] = parts;
    const integer = (s, min, max) => /^\d+$/.test(s) && +s >= min && +s <= max;
    if (parts.length === 5 && integer(minute,0,59) && integer(hour,0,23)) {
      const time = hour.padStart(2,"0") + ":" + minute.padStart(2,"0");
      if (month === "*" && day === "*") {
        if (week === "*") return "每天 " + time;
        if (week === "1-5") return "工作日 " + time;
        if (integer(week,0,7)) return "每周" + "日一二三四五六日"[+week] + " " + time;
      }
      if (week === "*" && integer(day,1,31)) {
        if (month === "*") return `每月 ${+day} 日 ${time}`;
        if (integer(month,1,12)) return `每年 ${+month} 月 ${+day} 日 ${time}`;
      }
    }
    return cron;
  }
  const time = [pattern.hour,pattern.minute].map(v => String(v ?? 0).padStart(2,"0")).join(":");
  if (pattern.kind === "daily") return "每天 " + time;
  if (pattern.kind === "weekly") return "每周" + "日一二三四五六"[pattern.weekday] + " " + time;
  if (pattern.kind === "once") return "单次执行";
  if (pattern.kind === "interval") return `每 ${pattern.everyMs / 1000} 秒`;
  return "";
}

function rowHtml(task, kind) {
  const goal = kind === "goals";
  const [group,status] = taskState(task,goal);
  const meta = goal ? `${task.turn_count || 0} 轮` : cadence(task);
  const title = task.title || task.name;
  const toggle = !goal && task.status !== "project-invalid" && !registrationStates.has(task.status);
  const stateText = !toggle || !["已启用","已暂停"].includes(status);
  const name = escape(title);
  const row = `<button class="record-row" data-record-kind="${kind}" data-record-id="${escape(task.id)}" data-hint="查看${goal ? "目标" : "定时任务"}详情"><span class="card-icon">${icon(goal ? "target" : "clock")}</span><span class="capability-copy"><span class="capability-name">${name}</span><small>${escape(meta)}</small></span>${stateText ? `<small class="record-state" data-tone="${group}">${escape(status)}</small>` : ""}${goal ? `<span class="row-chevron" aria-hidden="true">${icon("chevron")}</span>` : ""}</button>`;
  if (!toggle) return row;
  const verb = task.enabled ? "暂停" : "恢复";
  return `<div class="routine-row">${row}<button class="schedule-switch" role="switch" aria-checked="${Boolean(task.enabled)}" aria-label="${name}定时执行" data-hint="${verb}此定时任务" data-task-action="${task.enabled ? "pause" : "resume"}" data-schedule-id="${escape(task.id)}" ${changingSchedules.has(task.id) ? "disabled" : ""}></button></div>`;
}

function setHtml(element, html) {
  if (element._taskHtml === html) return;
  element.innerHTML = html;
  element._taskHtml = html;
}

export function renderTasks() {
  const query = $("#task-search").value.trim().toLocaleLowerCase();
  const focus = document.activeElement?.closest("[data-record-id]");
  document.querySelectorAll("[data-task-filter]").forEach(b => b.setAttribute("aria-pressed",String(b.dataset.taskFilter === taskFilter)));
  for (const [kind,stem] of [["goals","goal"],["schedules","schedule"]]) {
    const goal = kind === "goals";
    const visible = state[kind].filter(item =>
      (!query || [item.title,item.name,item.prompt].join(" ").toLocaleLowerCase().includes(query)) &&
      (taskFilter === "all" || taskState(item,goal)[0] === taskFilter));
    const ready = taskLoads[kind] === "ready";
    const label = goal ? "目标" : "定时任务";
    const empty = query || taskFilter !== "all" ? `没有匹配的${label}` : `还没有${label}`;
    const error = taskLoads[kind] === "error";
    $(`#${stem}-count`).textContent = ready ? `${visible.length} 项` : "";
    const fallback = `<div class="task-empty" role="status">${ready && !error ? `<span class="task-empty-icon" aria-hidden="true">${icon(goal ? "target" : "clock")}</span>` : ""}<span>${error ? "暂时无法读取" + label : ready ? empty : "正在读取…"}</span>${error ? '<button class="text-button" data-action="refresh-tasks">重新读取</button>' : ""}</div>`;
    const partial = taskLoads[kind] === "partial";
    const warning = partial ? '<div class="task-empty" role="status">其余定时任务暂时无法读取<button class="text-button" data-action="refresh-tasks">重新读取</button></div>' : "";
    const rows = ready || partial ? visible.map(item=>rowHtml(item,kind)).join("") : "";
    setHtml($(`#${stem}-list`), rows + warning || fallback);
  }
  if (focus && !focus.isConnected && !selected && !editor && state.view === "tasks") {
    ($(rowSelector(focus.dataset.recordKind,focus.dataset.recordId)) || $("#task-search")).focus({preventScroll:true});
  }
  if (selected && !editor) paintDetail();
}

export function showTask(kind,id) {
  if (!["goals","schedules"].includes(kind)) return;
  if (!selected && !editor) rememberList(rowSelector(kind,id));
  selected = {kind,id}; editor = null;
  surface("task-detail");
  paintDetail();
  $("#tasks-view").scrollTop = 0;
  $("#task-record h1")?.focus({preventScroll:true});
  return readSelectedHistory();
}

function readSelectedHistory() {
  if (selected?.kind === "schedules" && record()?.history_loaded === false)
    return taskReader.read({only:"schedules", historyFor:selected.id});
}

function paintDetail() {
  const task = record(), host = $("#task-record");
  if (!task) {
    setHtml(host, `<p role="status">${taskLoads[selected.kind] === "ready" ? "这项任务已移除" : "暂时无法读取任务详情"}</p>`);
    return;
  }
  const goal = selected.kind === "goals", [group,status] = taskState(task,goal);
  const id = escape(task.id), ref = goal ? `data-goal-id="${id}"` : `data-schedule-id="${id}"`;
  const actions = [];
  const action = (value,name,glyph) => `<button class="secondary-button" data-task-action="${value}" ${ref}>${icon(glyph)}${name}</button>`;
  const pending = !goal && registrationStates.get(task.status);
  if (pending?.retry) actions.push(action("retry-registration", pending.retry, "refresh"));
  const editable = goal ? !["active","complete","completed"].includes(task.status) : !pending && (!task.schedule?.kind || task.schedule.kind === "cron");
  if (editable) actions.push(action("edit",goal ? "编辑目标" : "编辑定时任务","edit"));
  const hasSession = goal ? task.session_available !== false : task.status !== "project-invalid";
  if (group !== "closed" && hasSession && !pending) {
    const active = goal ? task.status === "active" : task.enabled;
    actions.push(action(active ? (goal ? "stop" : "pause") : (goal ? "continue" : "resume"),active ? "暂停" : "继续",active ? "pause" : "play"));
  }
  const sid = goal ? task.session_id : task.native_session_id;
  if (sid && hasSession) actions.push(`<button class="text-button" data-session="${escape(sid)}">${icon("chat")}打开会话</button>`);
  const until = nextRun(task);
  const facts = goal ? [["已用轮次",`${task.turn_count || 0} / ${task.max_turns || "—"}`]] :
    [["执行周期",cadence(task)],["时区",task.schedule?.timeZone],["下次执行",until.replace(/^下次 /,"")]];
  const scheduleTime = at => {
    if (!Number.isFinite(at)) return "";
    try {
      return new Date(at).toLocaleString("zh-CN", {timeZone:task.schedule?.timeZone, month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
    } catch { return new Date(at).toISOString(); }
  };
  const upcoming = (task.upcoming || []).map(entry => scheduleTime(entry.at)).filter(Boolean);
  const historyMessage = task.history_loaded !== false ? "暂无派发记录" : taskLoads.schedules === "error" ? "暂时无法读取派发记录" : "正在读取派发记录…";
  const dispatches = (task.history || []).map(entry => {
    const status = entry.source === "recovery" && entry.status === "pending" && entry.detail?.includes("已跳过") ? "离线跳过" :
      ({accepted:"已派发",pending:"待处理",failed:"派发失败",unknown:"待确认"}[entry.status] || entry.status);
    return `<li><time>${escape(scheduleTime(entry.triggeredAt))}</time><strong>${escape(status)}</strong><span>${escape(entry.detail)}</span></li>`;
  });
  const sections = [["任务内容",task.prompt],["当前进展",task.current_step],[goal ? "最近结果" : "最近派发",task.last_output || (!dispatches.length && task.last_result) || task.lastStatus],["错误",task.last_error]];
  const html = `<header class="detail-heading"><span class="detail-icon">${icon(goal?"target":"clock")}</span><h1 tabindex="-1">${escape(task.title || task.name)}</h1></header>
    <dl class="record-facts"><div><dt>状态</dt><dd class="record-state" data-tone="${group}">${escape(status)}</dd></div>${facts.filter(([,v])=>v).map(([k,v])=>`<div><dt>${k}</dt><dd>${escape(v)}</dd></div>`).join("")}</dl>
    ${sections.filter(([,v])=>v).map(([k,v])=>`<section class="record-section"><h2>${k}</h2><p>${escape(v)}</p></section>`).join("")}
    ${goal && task.attachments?.length ? `<section class="record-section"><h2>附件</h2>${attachmentLinks(task.attachments)}</section>` : ""}
    ${upcoming.length ? `<details class="schedule-help" data-disclosure="upcoming"><summary>接下来 ${upcoming.length} 次触发</summary><ol class="schedule-records">${upcoming.map(time => `<li>${escape(time)}</li>`).join("")}</ol></details>` : ""}
    ${!goal ? `<section class="record-section"><h2>派发记录</h2>${dispatches.length ? `<ol class="schedule-records">${dispatches.slice(0,3).join("")}</ol>` : `<p class="quiet-state">${historyMessage}</p>`}${dispatches.length > 3 ? `<details class="schedule-help" data-disclosure="history"><summary>更早的 ${dispatches.length-3} 条记录</summary><ol class="schedule-records">${dispatches.slice(3).join("")}</ol></details>` : ""}</section>` : ""}
    <footer class="record-tools">${actions.join("")}<button class="text-button remove-record" data-task-action="${task.status === "pending-removal" ? "retry-removal" : "delete"}" ${ref}>${icon("trash")}${task.status === "pending-removal" ? "重试移除" : goal ? "移除目标" : "移除定时任务"}</button></footer>`;
  if (host._taskHtml !== html) {
    const expanded = host.dataset.record === id ? [...host.querySelectorAll("details[open]")].map(node => node.dataset.disclosure) : [];
    host.dataset.record = id;
    setHtml(host,html);
    for (const node of host.querySelectorAll("[data-disclosure]")) node.open = expanded.includes(node.dataset.disclosure);
  }
}

export async function taskAction(action, goalId, scheduleId) {
  const goal = Boolean(goalId), id = goalId || scheduleId;
  if (action === "edit") return openTaskEditor();
  if (!goal && changingSchedules.has(id)) return;
  const path = `/api/${goal ? "goals" : "schedules"}/${encodeURIComponent(id)}`;
  if (action === "delete" || action === "retry-removal") {
    const remove = async () => {
      const result = await api(path,{method:"DELETE"});
      if (state.view === "tasks") {
        await loadTasks(goal ? "goals" : "schedules", true);
        if (!result.removal_pending && selected?.id === id) backToTasks();
      }
      if (result.removal_pending) ui.toast(registrationStates.get("pending-removal").notice);
    };
    if (action === "retry-removal") return remove();
    const target = state[goal ? "goals" : "schedules"].find(item => item.id === id);
    ui.dialog("移除任务",`<p>移除“${escape(target?.title || target?.name || "这项任务")}”？相关对话和项目文件会保留。</p>`,{label:"移除",danger:true,onSubmit:remove});
    return;
  }
  const selector = `[role=switch][data-schedule-id="${CSS.escape(id)}"]`;
  const returnToSwitch = !goal && document.activeElement?.matches(selector);
  if (!goal) {
    changingSchedules.add(id);
    if ($(selector)) $(selector).disabled = true;
  }
  try {
    const result = await api(path,{method:"PATCH",body:{action}});
    if (state.view === "tasks") await loadTasks(goal ? "goals" : "schedules", true);
    if (result.changed === false) return ui.toast("任务已变更，请核对当前状态", true);
    ui.toast(action === "retry-registration" ? "定时任务已登记" : ["continue","resume"].includes(action) ? "已继续" : "已暂停");
  } finally {
    changingSchedules.delete(id);
    if (state.view === "tasks") {
      renderTasks();
      const button = $(selector);
      if (button) button.disabled = false;
      if (returnToSwitch && document.activeElement === document.body)
        (button || $("#task-search")).focus({preventScroll:true});
    }
  }
}

export function openTaskEditor(create = false, prompt = "") {
  if (saving) return;
  const task = create ? null : record();
  if (!create && !task) return;
  if (create) { selected = null; rememberList('[data-action="new-schedule"]'); }
  detailTop = $("#tasks-view").scrollTop;
  const goal = !create && selected.kind === "goals";
  const zone = task?.schedule?.timeZone || "Asia/Shanghai";
  editor = {task,goal,zone, target:create ? {
    submission_id:Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2,"0")).join(""),
    session_id:state.session?.session_id || "",workdir:state.workdir,model:state.model} : null};
  surface("task-editor");
  $("#task-edit-title").textContent = create ? "新建定时任务" : goal ? "编辑目标" : "编辑定时任务";
  $("#task-edit-origin").textContent = create ? "目标与任务" : "任务详情";
  const form = $("#task-edit-form");
  const cron = task?.cron || task?.schedule?.expression || "0 9 * * 1-5";
  const presets = [...schedulePresets].map(([v,l])=>`<option value="${v}">${l}</option>`).join("");
  form.innerHTML = `<label class="field">名称<input name="title" required maxlength="${goal?160:100}" value="${escape(task?.title || task?.name || "")}"></label>
   <label class="field">任务内容<textarea name="prompt" rows="6" required>${escape(task?.prompt || prompt)}</textarea></label>
   ${goal ? "" : `<div class="form-grid"><label class="field">执行时间（${escape(zone === "Asia/Shanghai" ? "上海时间" : zone)}）<select name="preset">${presets}<option value="custom">自定义 Cron</option></select></label><label class="field">Cron 表达式<input name="cron" value="${escape(cron)}"></label></div>
   <details class="schedule-help"><summary data-hint="执行规则">执行规则</summary><p>应用运行时执行。会话忙碌时等待空闲，重启时跳过错过的时间。</p></details>`}
   <footer class="editor-bar"><span role="status"></span><button type="button" data-action="cancel-task-edit" class="secondary-button">取消</button><button class="primary-button" type="submit">${create ? "创建" : "保存修改"}</button></footer>`;
  if (!goal) {
    const preset = form.elements.preset;
    preset.value = schedulePresets.has(cron) ? cron : "custom";
    const sync = () => {
      const custom = preset.value === "custom";
      form.elements.cron.closest("label").hidden = !custom;
      form.elements.cron.disabled = !custom;
      form.elements.cron.required = custom;
    };
    preset.addEventListener("change",sync); sync();
  }
  $("#tasks-view").scrollTop = 0;
  form.elements.title.focus({preventScroll:true});
}

export function cancelTaskEdit() {
  if (!editor || saving) return;
  editor = null;
  if (!selected) return backToTasks();
  surface("task-detail"); paintDetail();
  $("#tasks-view").scrollTop = detailTop;
  $("#task-record [data-task-action=edit]")?.focus({preventScroll:true});
}

export async function saveTask() {
  if (!editor || saving) return;
  const current = editor, {task,goal,zone} = current, form = $("#task-edit-form");
  const data = new FormData(form);
  const body = {title:data.get("title").trim(),prompt:data.get("prompt").trim()};
  if (goal) body.original = {title:task.title,prompt:task.prompt};
  else {
    Object.assign(body,{cron:data.get("preset") === "custom" ? data.get("cron") : data.get("preset"),time_zone:zone});
    if (task) body.original = {name:task.name || task.title, prompt:task.prompt, schedule:task.schedule};
  }
  const url = goal ? "/api/goals" : "/api/schedules";
  if (!task) Object.assign(body,current.target);
  else body.action = "edit";
  saving = true;
  const controls = [...form.elements].filter(el=> !el.disabled);
  controls.forEach(el=>el.disabled=true);
  try {
    const response = await api(task ? `${url}/${encodeURIComponent(task.id)}` : url,{method:task ? "PATCH" : "POST",body});
    if (response.changed === false) throw new Error("任务已移除，请返回列表");
    await loadTasks(goal ? "goals" : "schedules", true);
    if (current !== editor) return;
    if (!task) selected = {kind:"schedules",id:response.schedule.id};
    editor = null;
    surface("task-detail"); paintDetail();
    $("#tasks-view").scrollTop = task ? detailTop : 0;
    ($("#task-record [data-task-action=edit]") || $("#task-record h1"))?.focus({preventScroll:true});
    if (task) ui.toast("修改已保存");
    else ui.toast(registrationStates.get(response.schedule.status)?.notice || "定时任务已创建");
    return readSelectedHistory();
  } catch (error) {
    form.querySelector("[role=status]").textContent = error.message;
    if (error.status === 409 && editor === current) await loadTasks(goal ? "goals" : "schedules", true);
  } finally { saving=false; controls.forEach(el=>el.disabled=false); }
}
