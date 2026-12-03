import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { showDiagnostics } = require(join(process.cwd(), "resources/viniper-ui/desktop/diagnostics-dialog.js"));

test("desktop diagnostics ask before export and preserve the selected file after interrupted delivery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "diagnostics-save-"));
  const target = join(directory, "chosen.json");
  let downloads = 0;
  const server = createServer((req, res) => {
    if (req.url === "/api/diagnostics") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ok: false, checks: [{ok: false, label: "模型配置", detail: "未配置"}]}));
      return;
    }
    downloads++;
    res.writeHead(200, {"Content-Type": "application/json", "Content-Length": 1000});
    res.write('{"fields":', () => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    await writeFile(target, "prior report");
    let exportRequested = false, saveCancelled = true, savePrompts = 0;
    const errors: string[] = [];
    const dialog = {
      async showMessageBox(_owner: unknown, options: {message: string; detail: string; type: string; buttons: string[]}) {
        assert.equal(options.type, "warning");
        assert.match(options.detail, /未配置/);
        return {response: exportRequested ? options.buttons.indexOf("导出本地诊断…") : 0};
      },
      async showSaveDialog() { savePrompts++; return {canceled: saveCancelled, filePath: target}; },
      showErrorBox(_title: string, message: string) { errors.push(message); },
    };
    await showDiagnostics(dialog, undefined, origin, "Viniper");
    assert.equal(savePrompts, 0);
    exportRequested = true;
    await showDiagnostics(dialog, undefined, origin, "Viniper");
    assert.equal(savePrompts, 1);
    assert.equal(downloads, 0);
    saveCancelled = false;
    await showDiagnostics(dialog, undefined, origin, "Viniper");
    assert.equal(downloads, 1);
    assert.equal(errors.length, 1);
    assert.deepEqual(await readdir(directory), ["chosen.json"]);
    assert.equal(await readFile(target, "utf8"), "prior report");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, {recursive: true, force: true});
  }
});
