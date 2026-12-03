import assert from "node:assert/strict";
import { test } from "node:test";
import { nextOccurrence, previewScheduleOccurrences } from "../../src/features/scheduler/schedule-calendar";
import { MemorySchedulerStore } from "./memory-scheduler-store";
import { SessionSnapshot } from "../../src/core/contracts";
import { SchedulerRuntimePort, SchedulerService } from "../../src/features/scheduler/scheduler-service";

class OverlapRuntime implements SchedulerRuntimePort {
  active = true;
  getSessionRoute() { return undefined; }
  async createSession(): Promise<SessionSnapshot> { throw new Error("not used"); }
  async send() { return { accepted: true, queued: false }; }
  hasActiveScheduleRun() { return this.active; }
}

test("CP4 scheduler previews use an IANA zone and keep the first fall-back occurrence", () => {
  const pattern = { kind: "daily" as const, hour: 2, minute: 30, timeZone: "America/New_York" };
  const spring = nextOccurrence(pattern, Date.parse("2026-03-07T10:00:00.000Z"));
  assert.equal(new Date(spring!).toISOString(), "2026-03-08T07:30:00.000Z");

  const fall = nextOccurrence({ ...pattern, hour: 1 }, Date.parse("2026-10-31T10:00:00.000Z"));
  assert.equal(new Date(fall!).toISOString(), "2026-11-01T05:30:00.000Z");
});

test("CP4 scheduler exposes three future previews for interval schedules", () => {
  const definition = { enabled: true, schedule: { kind: "interval" as const, everyMs: 5000 }, nextRunAt: 6000 };
  assert.deepEqual(previewScheduleOccurrences(definition, 3).map(row => row.at), [6000, 11000, 16000]);
});

test("CP4 scheduler merges same-plan overlap into one pending recovery", async () => {
  const store = new MemorySchedulerStore();
  const runtime = new OverlapRuntime();
  const service = new SchedulerService(store, runtime, "D:\\Agent", { now: () => 10_000, setTimeout: () => 1, clearTimeout: () => undefined });
  await service.initialize();
  const session = await service.create({
    name: "重叠",
    prompt: "合并",
    schedule: { kind: "interval", everyMs: 1_000 },
    target: { kind: "new-session" },
  });
  await service.runNow(session.id);
  await service.runNow(session.id);
  await service.runNow(session.id);
  assert.equal(service.snapshot().history.filter((item) => item.status === "pending").length, 1);
  assert.equal(service.snapshot().definitions[0].overlapPending, true);
  service.dispose();
});
