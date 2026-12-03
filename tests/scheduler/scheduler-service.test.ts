import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentIntent, SessionSnapshot } from "../../src/core/contracts";
import { MemorySchedulerStore } from "./memory-scheduler-store";
import { nextOccurrence } from "../../src/features/scheduler/schedule-calendar";
import { SchedulerClock, SchedulerRuntimePort, SchedulerService } from "../../src/features/scheduler/scheduler-service";
import { createSessionSnapshot } from "../../src/features/sessions/session-factory";

class FakeRuntime implements SchedulerRuntimePort {
  readonly sessions = new Map<string, SessionSnapshot>();
  readonly intents: AgentIntent[] = [];
  constructor() { const session = createSessionSnapshot("D:\\Agent", 0); this.sessions.set(session.id, session); }
  getSessionRoute(sessionId: string) { return structuredClone(this.sessions.get(sessionId)); }
  async createSession(workingDirectory = "D:\\Agent") { const session = createSessionSnapshot(workingDirectory, 0); this.sessions.set(session.id, session); return structuredClone(session); }
  async send(intent: AgentIntent) { this.intents.push(structuredClone(intent)); return { accepted: true, queued: false }; }
}

class FakeClock implements SchedulerClock {
  private nextId = 0;
  private timers = new Map<number, { at: number; callback: () => void }>();
  constructor(private value: number) {}
  now = () => this.value;
  setTimeout(callback: () => void, delayMs: number) { const id = ++this.nextId; this.timers.set(id, { at: this.value + delayMs, callback }); return id; }
  clearTimeout(handle: unknown) { this.timers.delete(handle as number); }
  async advance(milliseconds: number) {
    this.value += milliseconds;
    const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.value);
    for (const [id, timer] of due) { this.timers.delete(id); timer.callback(); }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("scheduler triggers once, respects pause, supports manual run and avoids recovery storms", async () => {
  const store = new MemorySchedulerStore();
  const runtime = new FakeRuntime();
  const clock = new FakeClock(1_000_000);
  const service = new SchedulerService(store, runtime, "D:\\Agent", clock);
  await service.initialize();
  const sessionId = [...runtime.sessions.keys()][0];

  const once = await service.create({
    name: "单次任务",
    prompt: "只触发一次",
    schedule: { kind: "once", runAt: clock.now() + 1_000 },
    target: { kind: "existing-session", sessionId },
  });
  await clock.advance(1_000);
  await waitFor(() => service.snapshot().history.length === 1);
  await clock.advance(10_000);
  assert.equal(service.snapshot().history.filter((item) => item.scheduleId === once.id).length, 1);
  assert.equal(service.snapshot().definitions.find((item) => item.id === once.id)?.nextRunAt, undefined);
  assert.equal(await service.delete(once.id), true);
  assert.equal(await service.runNow(once.id), false);

  const interval = await service.create({
    name: "间隔任务",
    prompt: "间隔执行",
    schedule: { kind: "interval", everyMs: 2_000 },
    target: { kind: "existing-session", sessionId },
  });
  await service.setEnabled(interval.id, false);
  await clock.advance(4_000);
  assert.equal(service.snapshot().history.some((item) => item.scheduleId === interval.id), false);
  await service.setEnabled(interval.id, true);
  await service.runNow(interval.id);
  assert.equal(service.snapshot().history.some((item) => item.scheduleId === interval.id && item.source === "manual"), true);

  service.dispose();
  const beforeRecovery = store.history.length;
  const laterClock = new FakeClock(clock.now() + 20_000);
  const recovered = new SchedulerService(store, runtime, "D:\\Agent", laterClock);
  await recovered.initialize();
  assert.equal(recovered.snapshot().history.length, beforeRecovery + 1);
  assert.equal(recovered.snapshot().history[0].source, "recovery");
  recovered.dispose();
});

test("scheduler calculates daily and weekly occurrences in local application time", () => {
  const from = new Date(2026, 7, 12, 10, 30, 0, 0);
  assert.equal(
    nextOccurrence({ kind: "daily", hour: 11, minute: 0 }, from.getTime()),
    new Date(2026, 7, 12, 11, 0, 0, 0).getTime(),
  );
  assert.equal(
    nextOccurrence({ kind: "daily", hour: 10, minute: 0 }, from.getTime()),
    new Date(2026, 7, 13, 10, 0, 0, 0).getTime(),
  );

  const weekday = from.getDay();
  assert.equal(
    nextOccurrence({ kind: "weekly", weekday, hour: 11, minute: 0 }, from.getTime()),
    new Date(2026, 7, 12, 11, 0, 0, 0).getTime(),
  );
  assert.equal(
    nextOccurrence({ kind: "weekly", weekday, hour: 10, minute: 0 }, from.getTime()),
    new Date(2026, 7, 19, 10, 0, 0, 0).getTime(),
  );
});

test("scheduler freezes fixed-model and smart-routing choices into the runtime intent", async () => {
  const store = new MemorySchedulerStore();
  const runtime = new FakeRuntime();
  const clock = new FakeClock(2_000_000);
  const service = new SchedulerService(store, runtime, "D:\\Agent", clock);
  await service.initialize();
  const sessionId = [...runtime.sessions.keys()][0];

  const fixed = await service.create({
    name: "固定模型",
    prompt: "检查项目",
    schedule: { kind: "once", runAt: clock.now() + 60_000 },
    target: { kind: "existing-session", sessionId },
    modelSelection: { mode: "fixed", providerId: "deepseek", modelId: "deepseek-chat" },
  });
  assert.equal((await service.runNow(fixed.id)), true);
  assert.deepEqual(runtime.intents.at(-1)?.routing, {
    mode: "fixed",
    providerId: "deepseek",
    modelId: "deepseek-chat",
  });

  const smart = await service.create({
    name: "智能模型",
    prompt: "整理摘要",
    schedule: { kind: "once", runAt: clock.now() + 60_000 },
    target: { kind: "existing-session", sessionId },
    modelSelection: { mode: "smart", strategy: "balanced" },
  });
  assert.equal((await service.runNow(smart.id)), true);
  assert.deepEqual(runtime.intents.at(-1)?.routing, { mode: "smart", strategy: "balanced" });
  assert.deepEqual(store.definitions.find((item) => item.id === smart.id)?.modelSelection, {
    mode: "smart",
    strategy: "balanced",
  });
  service.dispose();
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 500) throw new Error("scheduler test timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("desktop cron persists, defers one busy occurrence, edits, pauses, and skips offline misfires", async()=>{
  const store=new MemorySchedulerStore(),runtime=new FakeRuntime(),clock=new FakeClock(Date.parse('2026-10-15T00:59:00Z'));
  const service=new SchedulerService(store,runtime,'/tmp',clock,true);await service.initialize();
  const target={kind:'existing-session' as const,sessionId:[...runtime.sessions.keys()][0]};
  const job=await service.create({name:'每日任务',prompt:'写一次结果',schedule:{kind:'cron',expression:'0 9 * * *',timeZone:'Asia/Shanghai'},target});
  assert.equal(job.nextRunAt,Date.parse('2026-10-15T01:00:00Z'));
  await clock.advance(60_000);assert.equal(runtime.intents.length,0);
  assert.equal((await service.claimDue()).length,1);assert.equal((await service.claimDue()).length,0);
  await service.deferExternal(job.id);await clock.advance(10_000);assert.equal((await service.claimDue()).length,1);
  await service.deferExternal(job.id);assert.equal(store.history.filter(h=>h.status==='pending').length,1);
  await clock.advance(10_000);assert.equal((await service.claimDue()).length,1);
  await service.recordExternal(job.id,true,'已开始');assert.equal((await service.claimDue()).length,0);
  assert.equal(await service.update(job.id,{name:'新的任务',prompt:'新的内容',schedule:{kind:'cron',expression:'*/5 * * * *',timeZone:'Asia/Shanghai'}}),true);
  await service.setEnabled(job.id,false);await clock.advance(600_000);assert.equal((await service.claimDue()).length,0);
  await service.setEnabled(job.id,true);service.dispose();await clock.advance(86_400_000);
  const reopened=new SchedulerService(store,runtime,'/tmp',clock,true);await reopened.initialize();
  assert.equal((await reopened.claimDue()).length,0);assert.equal(runtime.intents.length,0);
  assert.equal(reopened.snapshot().definitions[0].name,'新的任务');
  assert.ok(reopened.snapshot().history.some(h=>h.detail.includes('离线')));
  await reopened.delete(job.id);assert.equal(reopened.snapshot().definitions[0].enabled,false);reopened.dispose();
});

test("cron uses timezone, field ranges and standard day-of-month/day-of-week union",()=>{
  const from=Date.parse('2026-10-15T01:01:00Z');
  assert.equal(nextOccurrence({kind:'cron',expression:'*/15 9-17 * * 1-5',timeZone:'Asia/Shanghai'},from),Date.parse('2026-10-15T01:15:00Z'));
  assert.equal(nextOccurrence({kind:'cron',expression:'0 9 1 * 1',timeZone:'Asia/Shanghai'},from),Date.parse('2026-10-19T01:00:00Z'));
  assert.throws(()=>nextOccurrence({kind:'cron',expression:'61 * * * *',timeZone:'Asia/Shanghai'},from));
});

test("closing joins a timer waiting for a session and stops the remaining dispatches", async () => {
  const store = new MemorySchedulerStore(), runtime = new FakeRuntime(), clock = new FakeClock(1000);
  const service = new SchedulerService(store, runtime, "fixture", clock);
  await service.initialize();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let sessionsCreated = 0;
  const create = runtime.createSession.bind(runtime);
  runtime.createSession = async root => { sessionsCreated++; entered(); await gate; return create(root); };
  for (const name of ["一", "二"]) await service.create({
    name, prompt: name, schedule: {kind: "interval", everyMs: 1000}, target: {kind: "new-session"},
  });
  await clock.advance(1000);
  await started;
  let stopped = false;
  const closing = Promise.resolve(service.dispose()).then(() => { stopped = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const stoppedEarly = stopped;
  release();
  await closing;
  await clock.advance(5000);
  assert.equal(stoppedEarly, false);
  assert.equal(sessionsCreated, 1);
  assert.deepEqual(runtime.intents, []);
  assert.equal(store.history.some(entry => entry.status === "accepted"), false);
});

test("a closing external scheduler waits for its pending claim and admits no later claims", async () => {
  const store = new MemorySchedulerStore(), runtime = new FakeRuntime(), clock = new FakeClock(1000);
  const service = new SchedulerService(store, runtime, "fixture", clock, true);
  await service.initialize();
  await service.create({name:"外部",prompt:"外部",schedule:{kind:"interval",everyMs:1000},target:{kind:"new-session"}});
  await clock.advance(1000);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const save = store.commitScheduleChanges.bind(store);
  store.commitScheduleChanges = async (rows, records) => { entered(); await gate; await save(rows, records); };
  const claim = service.claimDue();
  await started;
  let stopped = false;
  const closing = Promise.resolve(service.dispose()).then(() => { stopped = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const stoppedEarly = stopped;
  release();
  await claim;
  await closing;
  await clock.advance(3000);
  assert.equal(stoppedEarly, false);
  assert.deepEqual(await service.claimDue(), []);
});

test("an edit rejected by storage stays out of snapshots and the next dispatch", async () => {
  const store = new MemorySchedulerStore(), runtime = new FakeRuntime(), clock = new FakeClock(1000);
  const service = new SchedulerService(store, runtime, "fixture", clock, true);
  await service.initialize();
  const job = await service.create({ name: "原计划", prompt: "原内容", schedule: {kind:"interval",everyMs:1000}, target:{kind:"new-session"} });
  const save = store.commitScheduleChanges.bind(store);
  store.commitScheduleChanges = async (rows, records) => {
    if (rows.some(d => d.prompt === "未保存")) throw new Error("fixture schedule write");
    await save(rows, records);
  };
  try {
    await assert.rejects(service.update(job.id, {name:"新计划", prompt:"未保存", schedule:{kind:"interval",everyMs:2000}}), /fixture schedule/);
    assert.equal(service.snapshot().definitions[0].prompt, "原内容");
    await clock.advance(1000);
    assert.deepEqual((await service.claimDue()).map(d => d.prompt), ["原内容"]);
  } finally { await service.dispose(); }
});

test("a busy one-time desktop job can be deferred and a late receipt preserves deletion", async () => {
  const store = new MemorySchedulerStore(), runtime = new FakeRuntime(), clock = new FakeClock(1000);
  const service = new SchedulerService(store, runtime, "fixture", clock, true);
  await service.initialize();
  try {
    const job = await service.create({ name:"单次",prompt:"合成任务",schedule:{kind:"once",runAt:2000},target:{kind:"new-session"} });
    await clock.advance(1000);
    assert.equal((await service.claimDue()).length, 1);
    await service.deferExternal(job.id);
    await clock.advance(10000);
    assert.deepEqual((await service.claimDue()).map(d => d.id), [job.id]);
    await service.delete(job.id);
    await service.recordExternal(job.id, true, "合成回执");
    assert.equal(service.snapshot().definitions[0].status, "deleted");
    assert.equal((await service.claimDue()).length, 0);
  } finally { await service.dispose(); }
});

test("a one-time runtime dispatch with a lost receipt cannot be sent again by recovery", async () => {
  const store = new MemorySchedulerStore(), runtime = new FakeRuntime(), clock = new FakeClock(1000);
  const service = new SchedulerService(store, runtime, "fixture", clock);
  await service.initialize();
  const job = await service.create({name:"回执",prompt:"一次",schedule:{kind:"once",runAt:5000},target:{kind:"new-session"}});
  const save = store.commitScheduleChanges.bind(store);
  store.commitScheduleChanges = async (changes, records) => {
    if (records.some(r => r.status === "accepted")) throw new Error("fixture receipt failure");
    await save(changes, records);
  };
  await assert.rejects(service.runNow(job.id), /fixture receipt failure/);
  assert.equal(runtime.intents.length, 1);
  assert.ok(store.definitions[0].claimId);
  await service.dispose();
  store.commitScheduleChanges = save;
  const recovered = new SchedulerService(store, runtime, "fixture", clock);
  await recovered.initialize();
  await clock.advance(6000);
  assert.equal(runtime.intents.length, 1);
  assert.equal(recovered.snapshot().history[0].status, "unknown");
  assert.equal(recovered.snapshot().definitions[0].claimId, undefined);
  await recovered.dispose();
});

test("a late desktop receipt cannot overwrite the newer occurrence or duplicate its own history", async () => {
  const store = new MemorySchedulerStore(), runtime = new FakeRuntime(), clock = new FakeClock(1000);
  const service = new SchedulerService(store, runtime, "fixture", clock, true);
  await service.initialize();
  const job = await service.create({name:"周期",prompt:"一次",schedule:{kind:"interval",everyMs:1000},target:{kind:"new-session"}});
  await clock.advance(1000);
  const [first] = await service.claimDue();
  await service.update(job.id, {name:"改名",prompt:"改后",schedule:{kind:"interval",everyMs:2000}});
  await clock.advance(2000);
  const [second] = await service.claimDue();
  await service.deferExternal(job.id, first.claimId);
  await service.recordExternal(job.id, true, "较早回执", first.claimId);
  assert.equal(service.snapshot().definitions[0].claimId, second.claimId);
  await service.recordExternal(job.id, true, "较早回执", first.claimId);
  await service.recordExternal(job.id, true, "新回执", second.claimId);
  assert.deepEqual(service.snapshot().history.map(row => row.detail), ["新回执", "较早回执"]);
  await service.dispose();
});

test("previews keep the scheduled instant and show only the first busy retry as catch-up", async () => {
  const clock = new FakeClock(1000);
  const service = new SchedulerService(new MemorySchedulerStore(), new FakeRuntime(), "fixture", clock, true);
  await service.initialize();
  try {
    const interval = await service.create({ name: "周期", prompt: "测试", schedule: { kind: "interval", everyMs: 1000 }, target: { kind: "new-session" } });
    const once = await service.create({ name: "一次", prompt: "测试", schedule: { kind: "once", runAt: 2000 }, target: { kind: "new-session" } });
    await clock.advance(500);
    assert.deepEqual(service.snapshot().previews![interval.id].map(row => row.at), [2000, 3000, 4000]);
    await clock.advance(500);
    for (const claim of await service.claimDue()) await service.deferExternal(claim.id, claim.claimId);
    const previews = service.snapshot().previews!;
    assert.deepEqual(previews[once.id], [{ at: 12000, source: "catch-up" }]);
    assert.deepEqual(previews[interval.id], [
      { at: 12000, source: "catch-up" }, { at: 13000, source: "normal" }, { at: 14000, source: "normal" },
    ]);
  } finally {
    await service.dispose();
  }
});

test("a schedule submission survives concurrent retries, restart, edits and removal", async () => {
  const store = new MemorySchedulerStore(), runtime = new FakeRuntime(), clock = new FakeClock(10_000);
  const session = [...runtime.sessions.keys()][0];
  const key = "b0".repeat(16);
  const draft = {name:"原任务", prompt:"原内容", target:{kind:"existing-session" as const, sessionId:session},
    schedule:{kind:"interval" as const, everyMs:60_000}};
  const first = new SchedulerService(store, runtime, "work", clock, true);
  await first.initialize();
  const [a,b] = await Promise.all([first.create(draft,key), first.create(draft,key)]);
  assert.equal(a.id,b.id);
  await first.update(a.id,{...draft, name:"已编辑"});
  await first.dispose();
  const reopened = new SchedulerService(store, runtime, "work", clock, true);
  await reopened.initialize();
  try {
    assert.equal((await reopened.create(draft,key)).name,"已编辑");
    await assert.rejects(reopened.create({...draft, target:{kind:"existing-session",sessionId:"other"}},key), /其他会话/);
    assert.equal(await reopened.delete(a.id),true);
    await assert.rejects(reopened.create(draft,key), /已移除/);
    assert.equal(reopened.snapshot().definitions.length,1);
  } finally { await reopened.dispose(); }
});

test("editing with the displayed original protects concurrent changes and a no-op retains the occurrence", async () => {
  const store = new MemorySchedulerStore(), clock = new FakeClock(10_000), runtime = new FakeRuntime();
  const service = new SchedulerService(store,runtime,"work",clock,true);
  await service.initialize();
  try {
    const original = {name:"任务",prompt:"第一次",schedule:{kind:"interval" as const,everyMs:2000}};
    const row = await service.create({...original,target:{kind:"new-session"}});
    await clock.advance(2000);
    const [claimed] = await service.claimDue();
    assert.ok(claimed.claimId);
    assert.equal(await service.update(row.id,original,original),true);
    assert.equal(service.snapshot().definitions[0].claimId,claimed.claimId);
    const edit = {...original,name:"修订"};
    assert.equal(await service.update(row.id,edit,original),true);
    const committed = service.snapshot();
    assert.equal(await service.update(row.id,edit,original),true);
    await assert.rejects(service.update(row.id,{...edit,prompt:"基于旧内容"},original));
    assert.deepEqual(service.snapshot(),committed);
  } finally { await service.dispose(); }
});

test("individual schedule histories survive activity elsewhere without changing the global recent window", async () => {
  const store = new MemorySchedulerStore(), runtime = new FakeRuntime(), clock = new FakeClock(1_000);
  const newService = () => new SchedulerService(store,runtime,"work",clock,true);
  const first = newService();
  await first.initialize();
  const draft = {name:"静默任务", prompt:"核验", target:{kind:"new-session" as const},schedule:{kind:"interval" as const,everyMs:60_000}};
  const quiet = await first.create(draft);
  const busy = await first.create({...draft,name:"近期任务"});
  await first.recordExternal(quiet.id,true,"较早回执");
  for (let i = 0; i < 55; i++) await first.recordExternal(busy.id,true,`近况 ${i}`);
  await first.dispose();
  const reopened = newService();
  await reopened.initialize();
  try {
    const recent = reopened.snapshot().history;
    assert.equal(recent.length,50);
    assert.ok(recent.every(record => record.scheduleId === busy.id));
    const bySchedule = reopened.snapshot("by-schedule").history;
    assert.deepEqual(bySchedule.filter(record => record.scheduleId === busy.id),recent);
    assert.deepEqual(bySchedule.filter(record => record.scheduleId === quiet.id).map(row=>row.detail),["较早回执"]);
    assert.deepEqual(reopened.snapshot({scheduleId:""}).history,[]);
    const detail = reopened.snapshot({scheduleId:quiet.id});
    assert.deepEqual(detail.history,bySchedule.filter(row => row.scheduleId === quiet.id));
    assert.deepEqual(Object.keys(detail.previews!),[quiet.id]);
  } finally { await reopened.dispose(); }
});
