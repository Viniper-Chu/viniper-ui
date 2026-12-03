import { api, escape, state } from "./api.js";
import { icon } from "./icons.js";

export function attachmentLinks(files) {
  return (files || []).map(file => {
    const label = escape(file.name || file.path || "附件");
    return file.path
      ? `<div><button class="file-link" data-file="${escape(file.path)}">${icon("file")}${label}</button></div>`
      : `<div>${label}</div>`;
  }).join("");
}

export async function openFile(path) {
  let value = path.replace(/(?::\d+){1,2}$/, "");
  if (!/^(?:\/|~\/|[A-Za-z]:)/.test(value))
    value = `${state.session?.workdir || state.workdir}/${value}`;
  await api("/api/files/open", { method: "POST", body: { path: value } });
}
