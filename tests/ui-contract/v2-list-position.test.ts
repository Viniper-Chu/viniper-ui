import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

const { captureListPosition, restoreListPosition } = require(join(process.cwd(), "resources/viniper-ui/static/v2/list-position.js"));

test("catalog return aligns a replacement row or its neighbor to the original viewport offset", () => {
  let focus = "";
  const rows = new Map();
  const row = (name: string, top: () => number) => ({
    getBoundingClientRect: () => ({ top: top() }),
    focus: (options: { preventScroll: boolean }) => { assert.ok(options.preventScroll); focus = name; },
  });
  rows.set("chosen", row("old", () => 90));
  const page = { scrollTop: 260, querySelector: (name: string) => rows.get(name) };
  const fallback = row("search", () => 0);
  const position = captureListPosition(page, "chosen", "next");
  rows.set("chosen", row("new", () => 130));
  page.scrollTop = 0;
  restoreListPosition(page, position, fallback);
  assert.deepEqual([focus, page.scrollTop], ["new", 300]);
  rows.delete("chosen");
  rows.set("next", row("next", () => 108));
  restoreListPosition(page, position, fallback);
  assert.deepEqual([focus, page.scrollTop], ["next", 278]);
  rows.clear();
  restoreListPosition(page, position, fallback);
  assert.deepEqual([focus, page.scrollTop], ["search", 260]);
});
