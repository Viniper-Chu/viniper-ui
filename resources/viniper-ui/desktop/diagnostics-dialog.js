const { createWriteStream } = require("node:fs");
const { mkdtemp, rename, rm } = require("node:fs/promises");
const { dirname, join } = require("node:path");
const { pipeline } = require("node:stream/promises");

async function showDiagnostics(dialog, window, origin, name) {
  try {
    const health = await fetch(new URL("/api/diagnostics", origin), { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!health.ok) throw new Error("本地自检服务未响应。");
    const { checks, ok } = await health.json();
    const lines = checks.map(item => `${item.ok ? "✓" : "×"} ${item.label}　${item.detail || ""}`);
    const choice = await dialog.showMessageBox(window, {
      type: ok ? "info" : "warning", title: `${name} 自检`,
      message: ok ? "自检通过" : "有项目需要处理", detail: lines.join("\n"),
      buttons: ["完成", "导出本地诊断…"], defaultId: 0, cancelId: 0,
    });
    if (choice.response !== 1) return;
    const target = await dialog.showSaveDialog(window, {
      title: "导出本地诊断", defaultPath: "Viniper-diagnostics.json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (target.canceled || !target.filePath) return;

    const staging = await mkdtemp(join(dirname(target.filePath), ".viniper-diagnostics-"));
    try {
      const report = await fetch(new URL("/api/diagnostics/report", origin), { redirect: "error" });
      if (!report.ok || !report.body || !/^application\/json\b/i.test(report.headers.get("content-type") || "")) {
        await report.body?.cancel();
        throw new Error("本地服务未能生成诊断文件。");
      }
      const temporary = join(staging, "report.json");
      await pipeline(report.body, createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
      await rename(temporary, target.filePath);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (error) {
    dialog.showErrorBox(`${name} 自检失败`, error.message);
  }
}

module.exports = { showDiagnostics };
