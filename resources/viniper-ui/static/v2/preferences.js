import { api, state, escape } from "./api.js";
import { ui } from "./ui.js";
import { icon } from "./icons.js";

export function readingSize(id) {
  return ({xs: "13px", sm: "14px", normal: "15px", lg: "17px", xl: "19px"})[id] || "15px";
}

const systemColors = matchMedia("(prefers-color-scheme: dark)");

function setReadingAppearance(target, theme, size) {
  const followsSystem = !theme || theme === "system";
  target.dataset.theme = (followsSystem ? systemColors.matches : theme === "dark") ? "dark" : "light";
  target.style.setProperty("--chat-size", readingSize(size));
}

export function applyTheme(appearance) {
  setReadingAppearance(document.documentElement, appearance.theme, appearance.font_size);
  const palette = getComputedStyle(document.documentElement);
  window.viniperDesktop
    ?.setTitlebarTheme({
      color: palette.getPropertyValue("--bg").trim(),
      symbolColor: palette.getPropertyValue("--ink").trim(),
    })
    .catch(() => {});
}

systemColors.addEventListener("change", () => {
  const saved = state.status?.settings?.appearance || {};
  if (!saved.theme || saved.theme === "system") applyTheme(saved);
  if (baseline && form().elements.theme.value === "system") previewAppearance();
});

export function preferenceFields() {
  return Array.from(document.querySelectorAll("#settings-fields [data-pref]"), row => {
    const panel = row.closest('[role="tabpanel"]');
    return {
      label: row.dataset.pref, name: row.dataset.control || row.querySelector("[name]").name, sectionId: panel.id,
      section: document.getElementById(panel.getAttribute("aria-labelledby")).textContent.trim(), aliases: row.dataset.alias || "",
    };
  });
}

export function focusPreference(name) {
  const field = form().elements[name];
  if (!field) return;
  const control = field instanceof RadioNodeList ? [...field].find(input => input.checked) || field[0] : field;
  control.focus();
}

export function clearPreferenceSearch() {
  document.querySelector("#preference-query").value = "";
  document.querySelector("#preference-results").hidden = true;
  form().hidden = false;
  document.querySelector("#preferences-page-title").textContent =
    document.querySelector(".settings-navigation [aria-selected=true]").textContent.trim();
}

export function setupPreferenceSearch(openField) {
  const input = document.querySelector("#preference-query");
  const results = document.querySelector("#preference-results");
  const list = document.querySelector("#preference-matches");
  input.addEventListener("input", () => {
    const query = input.value.trim().toLocaleLowerCase();
    results.hidden = !query;
    form().hidden = Boolean(query);
    if (!query) { clearPreferenceSearch(); return; }
    document.querySelector("#preferences-page-title").textContent = "搜索结果";
    const matches = preferenceFields().filter(field =>
      [field.label, field.name, field.section, field.aliases].join(" ").toLocaleLowerCase().includes(query));
    list.innerHTML = matches.map(field =>
      `<button class="preference-match" data-match="${escape(field.name)}" data-panel="${escape(field.sectionId)}"><span>${escape(field.label)}</span><small>${escape(field.section)}</small></button>`
    ).join("") || "<p role=\"status\">没有匹配的设置</p>";
    results.scrollTop = 0;
  });
  list.addEventListener("click", event => {
    const match = event.target.closest("button[data-match]");
    if (match) openField(match.dataset.panel, match.dataset.match);
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing || results.hidden) return;
    const first = list.querySelector("button");
    if (first && ["ArrowDown", "Enter"].includes(event.key)) {
      event.preventDefault();
      if (event.key === "Enter") first.click();
      else first.focus();
    }
  });
}

export function selectSettingsSection(id) {
  clearPreferenceSearch();
  document.querySelector(".preferences-scroll").scrollTop = 0;
  for (const tab of document.querySelectorAll("[data-settings-section]")) {
    const selected = tab.dataset.settingsSection === id;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected) document.querySelector("#preferences-page-title").textContent = tab.textContent.trim();
    document.getElementById(tab.dataset.settingsSection).hidden = !selected;
  }
}
function versionReview(panel, title, savedLabel, apply) {
  panel.append(document.querySelector("#version-review").content.cloneNode(true));
  panel.setAttribute("aria-label", title);
  panel.querySelector("h3").textContent = title;
  panel.querySelector('[data-version-choice="saved"]').textContent = savedLabel;
  let saved = null;
  function show(value) {
    saved = value;
    panel.hidden = value === null;
    panel.querySelector("pre").textContent = Array.isArray(value) ? value.join("\n") : value ?? "";
  }
  function resolve(useSaved) {
    if (saved === null) return;
    const current = saved;
    show(null);
    apply(current, useSaved);
  }
  panel.addEventListener("click", event => {
    const button = event.target.closest("[data-version-choice]");
    if (button) resolve(button.dataset.versionChoice === "saved");
  });
  return {show, resolve, get pending() { return saved !== null; }};
}

let services = [];
let serviceModels = {};
export function editModelService(id) {
  if (!services.length) return ui.toast("模型服务目录尚未就绪", true);
  const choices = services.map(s => `<option value="${escape(s.id)}" ${s.id === id ? "selected" : ""}>${escape(s.label)}</option>`).join("");
  let original;
  ui.dialog("模型服务", `<label class="field">服务<select name="service">${choices}</select></label>
    <label class="field">模型 ID<textarea name="models" rows="3" placeholder="每行一个模型 ID"></textarea></label>
    <section class="edit-conflict" hidden></section>
    <label class="field">API 密钥<input type="password" name="credential" autocomplete="new-password" placeholder="留空保留现有密钥"></label>
    <p class="room-note" id="service-endpoint"></p>`,
    {label:"保存服务",onSubmit:async data => {
      const service = data.get("service"), models = data.get("models").trim().split(/\s+/).filter(Boolean);
      const key = data.get("credential").trim();
      const {models:input, service:select, credential} = form.elements;
      input.readOnly = select.disabled = credential.readOnly = true;
      try {
        const result = await api("/api/model-services/" + encodeURIComponent(service), {method:"PUT",body:{models,original}});
        original = serviceModels[service] = result.models;
        input.value = original.join("\n");
        renderServices();
        if (key) {
          const saved = await window.viniperDesktop?.saveProviderSecret(service === "deepseek" ? "discussion" : "service-" + service, key);
          if (!saved?.ok) throw new Error("模型列表已保存，请在桌面应用中保存服务密钥");
          credential.value = "";
        }
        await ui.loadStatus();
      } catch (error) {
        if (error.status === 409 && Array.isArray(error.current)) {
          serviceModels[service] = error.current;
          renderServices();
          review.show(error.current);
          input.setCustomValidity("请先核对已保存的列表");
        }
        throw error;
      } finally {
        input.readOnly = select.disabled = credential.readOnly = false;
      }
    }});
  const form = document.querySelector("#dialog form");
  const review = versionReview(form.querySelector(".edit-conflict"), "已保存的模型列表", "采用已保存列表", (saved, useSaved) => {
    original = saved;
    if (useSaved) form.elements.models.value = saved.join("\n");
    form.elements.models.setCustomValidity("");
    form.querySelector("[role=alert]")?.remove();
    form.elements.models.focus();
  });
  function select() {
    const id = form.elements.service.value;
    original = serviceModels[id] || [];
    form.elements.models.value = original.join("\n");
    form.elements.models.setCustomValidity("");
    form.elements.credential.value = "";
    form.querySelector("[role=alert]")?.remove();
    review.show(null);
    document.querySelector("#service-endpoint").textContent = services.find(s => s.id === id)?.endpoint || "";
  }
  form.elements.service.onchange = select; select();
}
function renderServices() {
  document.querySelector("#registered-services").innerHTML = services.filter(s => serviceModels[s.id]?.length).map(s =>
    `<button type="button" class="preferences-service" data-model-service="${escape(s.id)}" title="编辑服务模型"><span>${escape(s.label)}</span><small>${serviceModels[s.id].length} 个模型</small>${icon("arrowRight")}</button>`).join("");
}
let baseline = null;
const instructionReview = versionReview(document.querySelector("#instruction-conflict"), "当前磁盘版本", "采用磁盘版本", (saved, useSaved) => {
  baseline.instructions = saved;
  if (useSaved) form().elements.instructions.value = saved;
  syncSettings();
  form().elements.instructions.focus();
});
let pending = null;
let saving = false;
const form = () => document.querySelector("#settings-form");
const result = () => document.querySelector("#settings-result");

export function loadSettings() {
  if (pending) return pending;
  if (saving || (baseline && changed().length)) return;
  pending = readSettings().finally(() => { pending = null; });
  return pending;
}

async function readSettings() {
  const fields = document.querySelector("#settings-fields");
  fields.disabled = true;
  form().querySelector(".form-actions").hidden = false;
  const save = form().querySelector("[type=submit]");
  save.disabled = true;
  save.dataset.hint = "正在读取设置";
  form().querySelector("[data-action=reload-settings]").hidden = true;
  result().textContent = "正在读取设置…";
  try {
    const [settings, instructions] = await Promise.all([
      api("/api/settings?mode=viniper"),
      api("/api/agent-instructions?mode=viniper"),
    ]);
    const s = settings.settings || {},
      p = s.provider || {};
    const form = document.querySelector("#settings-form");
    form.querySelector(".size-options").innerHTML = settings.font_sizes.map(size =>
      `<label><input type="radio" name="font-size" value="${escape(size.id)}"><span>${escape(size.label)}</span></label>`
    ).join("");
    const values = {
      "provider-label": p.label || "",
      "provider-id": p.id || "custom",
      "base-url": p.base_url || "",
      "model-id": p.model || state.model,
      "model-list": (p.models || []).map(m => m.id).join("\n"),
      "api-key": "",
      "discussion-key": "",
      theme: s.appearance?.theme || "system",
      "font-size": s.appearance?.font_size || "normal",
      workdir: s.workspace?.default_root || state.workdir,
      instructions:
        instructions.content || instructions.instructions?.content || "",
    };
    if (
      p.id &&
      ![...form.elements["provider-id"].options].some((o) => o.value === p.id)
    )
      form.elements["provider-id"].add(new Option(p.label || p.id, p.id));
    for (const [key, value] of Object.entries(values))
      form.elements[key].value = value;
    form.elements["api-key"].placeholder = p.api_key_access === "local-placeholder" ? "本地模型无需密钥" : p.api_key_configured
      ? "已安全保存；留空保留现有密钥"
      : "输入 API key";
    document.querySelector("#primary-model-options").innerHTML = (p.models || []).map(m =>
      `<option value="${escape(m.id)}">${escape(m.label || m.id)}</option>`).join("");
    services = settings.model_services || [];
    serviceModels = s.service_models || {};
    renderServices();
    const cloud = settings.cloud_connection || {};
    document.querySelector("#cloud-model").textContent = cloud.label || "DeepSeek Flash";
    document.querySelector("#cloud-endpoint").textContent = cloud.endpoint || "—";
    form.elements["discussion-key"].placeholder = cloud.configured ? "已安全保存 · 可在会话中选择" : "保存后可用于云端会话和群聊";
    baseline = values;
    instructionReview.show(null);
    fields.disabled = false;
    document.querySelector("#browse-workdir").hidden = !window.viniperDesktop?.chooseProject;
    syncSettings();
  } catch (error) {
    baseline = null;
    save.dataset.hint = "重新读取设置后可以保存";
    result().textContent = "未能读取设置";
    form().querySelector("[data-action=reload-settings]").hidden = false;
    throw error;
  }
}

function changed() {
  return Object.keys(baseline || {}).filter(name => form().elements[name].value !== baseline[name]);
}

function previewAppearance() {
  const preview = document.querySelector("#reading-preview");
  const {theme} = form().elements;
  setReadingAppearance(preview, theme.value, form().elements["font-size"].value);
  if (!preview.querySelector(".preview-answer").hasChildNodes()) {
    preview.querySelector(".preview-answer").innerHTML = globalThis.ViniperMarkdown.render("由 $f(x)=(x-1)^2$ 可知，当 $x=1$ 时，函数取得最小值 $0$。");
  }
}

export function syncSettings(message) {
  if (!baseline) return;
  const dirty = changed().length > 0;
  result().textContent = message ?? (dirty ? "有未保存的更改" : "");
  form().querySelector(".form-actions").hidden = !dirty && !result().textContent;
  const save = form().querySelector("[type=submit]");
  save.disabled = !dirty || saving || instructionReview.pending;
  save.hidden = !dirty && !saving;
  save.dataset.hint = saving ? "正在保存更改" : dirty ? "保存各分区已修改的设置" : "没有需要保存的更改";
  form().querySelector("[data-action=discard-settings]").hidden = !dirty || saving;
  previewAppearance();
}

export function discardSettings() {
  if (!baseline || saving) return;
  instructionReview.resolve(true);
  for (const [name, value] of Object.entries(baseline)) form().elements[name].value = value;
  syncSettings();
}

export async function saveSettings() {
  if (!baseline || saving || instructionReview.pending || !changed().length) return;
  const fields = [...changed()];
  const values = form().elements;
  saving = true;
  document.querySelector("#settings-fields").disabled = true;
  syncSettings("正在保存…");
  try {
    for (const [field, mode] of [["api-key", "viniper"], ["discussion-key", "discussion"]]) {
      if (!fields.includes(field)) continue;
      if (!window.viniperDesktop?.saveProviderSecret) throw new Error("请在 Viniper 桌面应用中保存密钥");
      const stored = await window.viniperDesktop.saveProviderSecret(mode, values[field].value);
      if (!stored.ok) throw new Error("钥匙串未完成保存");
      values[field].value = "";
      values[field].placeholder = "已安全保存，留空保留现有密钥";
    }
    const mappings = {
      "provider-label": ["provider", "label"], "provider-id": ["provider", "id"],
      "base-url": ["provider", "base_url"], "model-id": ["provider", "model"], "model-list": ["provider", "models"],
      theme: ["appearance", "theme"], "font-size": ["appearance", "font_size"], workdir: ["workspace", "default_root"],
    };
    const settings = {};
    const preferences = fields.filter(name => mappings[name]);
    for (const name of preferences) {
      const [group, key] = mappings[name];
      const known = state.status?.models || [];
      (settings[group] ||= {})[key] = name === "model-list"
        ? [...new Set([values["model-id"].value.trim(), ...values[name].value.split(/\s+/)].filter(Boolean))]
          .map(id => ({id,label:known.find(m => m.id === id)?.label || id}))
        : values[name].value;
    }
    if (preferences.length) {
      await api("/api/settings", { method: "PUT", body: { mode: "viniper", settings } });
      for (const name of preferences) baseline[name] = values[name].value;
      if (preferences.includes("model-id")) state.model = values["model-id"].value;
    }
    if (fields.includes("instructions")) {
      try {
        await api("/api/agent-instructions", {method:"PUT", body:{mode:"viniper",content:values.instructions.value,original:baseline.instructions}});
        baseline.instructions = values.instructions.value;
      } catch (error) {
        if (error.status === 409 && typeof error.current === "string") {
          instructionReview.show(error.current);
          selectSettingsSection("instruction-settings");
        }
        throw error;
      }
    }
    await ui.loadStatus();
    result().textContent = "设置已保存";
  } catch (error) {
    result().textContent = (changed().length ? "仍有更改尚未保存" : "设置已写入，状态刷新失败") + " · " + error.message;
    throw error;
  } finally {
    saving = false;
    document.querySelector("#settings-fields").disabled = false;
    syncSettings(result().textContent);
  }
}
