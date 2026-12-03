import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const build = spawnSync(process.execPath, [join(root, "scripts", "build.mjs")], {
  cwd: root, encoding: "utf8", windowsHide: true,
});
if (build.error) throw build.error;
if (build.status !== 0) {
  process.stderr.write((build.stdout || "") + (build.stderr || ""));
  process.exit(build.status ?? 1);
}

const require = createRequire(import.meta.url);
const { runCli } = require(join(root, "dist", "src", "platform", "cli", "main.js"));
process.exitCode = await runCli(process.argv.slice(2));
