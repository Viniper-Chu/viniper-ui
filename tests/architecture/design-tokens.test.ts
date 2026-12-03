import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("required CSS custom properties in the desktop UI have a declaration", () => {
  const root = join(process.cwd(), "resources/viniper-ui/static");
  const files = ["index.html", ...readdirSync(join(root, "v2")).map(file => "v2/" + file)];
  const defined = new Set<string>();
  const required = new Map<string, string>();
  for (const file of files.filter(name => /\.(css|js|html)$/u.test(name))) {
    const source = readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
    for (const match of source.matchAll(/(--[\w-]+)\s*:/gu)) defined.add(match[1]);
    for (const match of source.matchAll(/\.setProperty\(\s*["'](--[\w-]+)["']/gu)) defined.add(match[1]);
    if (file.endsWith(".css")) {
      for (const match of source.matchAll(/var\(\s*(--[\w-]+)\s*\)/gu)) required.set(match[1], file);
    }
  }
  const missing = [...required].filter(([name]) => !defined.has(name));
  assert.deepEqual(missing, []);
});
