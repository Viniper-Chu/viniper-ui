import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
const {loadTasks, taskAction} = require(resolve("resources/viniper-ui/static/v2/tasks.js"));
const {ui} = require(resolve("resources/viniper-ui/static/v2/ui.js"));

test("routine labels preserve unsupported calendar semantics and distinguish weekday from month day", async (t) => {
  const nodes: Record<string, any> = Object.fromEntries(
    ["#task-search", "#goal-count", "#schedule-count", "#goal-list", "#schedule-list"].map(id => [id, {value: ""}])
  );
  Object.assign(globalThis, { document: {querySelector: (id: string) => nodes[id], querySelectorAll: () => []} });
  let expression = "";
  t.mock.method(globalThis, "fetch", async (path: string) => Response.json(path.includes("/goals")
    ? {goals: []} : {schedules: [{id: "example", name: "任务", cron: expression}]}));
  for (const [cron, label] of [
    ["5 8 * * 0", "每周日 08:05"], ["5 8 * * 7", "每周日 08:05"],
    ["15 8 1 * *", "每月 1 日 08:15"], ["15 8 1 1 *", "每年 1 月 1 日 08:15"],
    ["7 17 * * 1-5", "工作日 17:07"], ["0 9 1 * 1", "0 9 1 * 1"], ["*/10 * * * *", "*/10 * * * *"],
  ]) {
    expression = cron;
    await loadTasks();
    assert.ok(nodes["#schedule-list"].innerHTML.includes(`<small>${label}</small>`), cron);
  }
});

test("a pending schedule change is sent only once and a failed change can be retried", async (t) => {
  const calls: string[] = [];
  let resolve!: () => void, reject!: (e: Error) => void;
  Object.assign(globalThis, {CSS: {escape: (id: string) => id}, document: {querySelector: () => null}});
  ui.toast = () => {};
  t.mock.method(globalThis, "fetch", (_path: string, opts: RequestInit) => {
    calls.push(JSON.parse(String(opts.body)).action);
    return new Promise<Response>((ok, fail) => { resolve = () => ok(Response.json({})); reject = fail; });
  });
  const action = () => taskAction("pause", undefined, "only-this-job");
  const first = action();
  await action();
  assert.deepEqual(calls, ["pause"]);
  reject(new Error("offline"));
  await assert.rejects(first, /offline/);
  const retry = action(); resolve(); await retry;
  assert.deepEqual(calls, ["pause", "pause"]);
});
