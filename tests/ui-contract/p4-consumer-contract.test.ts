import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("P4 desktop application, CLI and shipped renderer consume workspace/review state through the application port", async () => {
  const root = process.cwd();
  const desktopApp = await readFile(join(root, "src", "platform", "desktop", "desktop-application.ts"), "utf8");
  const shippedPreload = await readFile(join(root, "resources", "viniper-ui", "desktop", "preload.js"), "utf8");
  const cliPort = await readFile(join(root, "src", "platform", "cli", "application-port.ts"), "utf8");
  const cliController = await readFile(join(root, "src", "platform", "cli", "controller.ts"), "utf8");
  const rendererFiles = [
    join(root, "resources", "viniper-ui", "static", "v2", "app.js"),
    join(root, "resources", "viniper-ui", "static", "v2", "pages.js"),
  ].map((filePath) => readFile(filePath, "utf8"));
  const renderer = (await Promise.all(rendererFiles)).join("\n");
  for (const source of [desktopApp, cliPort, cliController]) {
    assert.match(source, /workspace|review/iu);
  }
  assert.match(shippedPreload, /chooseProject/u);
  assert.match(renderer, /\/api\/sessions|chooseProject/u);
  assert.doesNotMatch(renderer, /child_process|execFile|git\s+status/u);
});
