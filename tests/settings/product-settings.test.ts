import assert from "node:assert/strict";
import test from "node:test";
import { ProductSettingsService } from "../../src/features/settings/product-settings-service";

test("a failed settings write never publishes the rejected value or leaks it into the next edit", async () => {
  let fail = true, reads = 0;
  const persisted: unknown[] = [];
  const settings = new ProductSettingsService({
    load: async () => { reads++; return { retentionDays: 14 }; },
    save: async (_key, value) => {
      if (fail) { fail = false; throw new Error("write failed"); }
      persisted.push(structuredClone(value));
    },
  });
  await Promise.all([settings.initialize(), settings.initialize()]);
  await assert.rejects(settings.update({ soundEnabled: true }), /write failed/u);
  assert.equal(settings.snapshot().soundEnabled, false);
  const [first, second] = await Promise.all([settings.update({ maxConcurrentRuns: 2 }), settings.update({ diagnosticsConsent: true })]);
  assert.equal(first.diagnosticsConsent, false);
  assert.equal(second.maxConcurrentRuns, 2);
  assert.equal(second.retentionDays, 14);
  assert.deepEqual(persisted, [first, second]);
  assert.equal(reads, 1);
});

test("settings persist only executable concurrency limits and recover invalid legacy fields independently", async () => {
  const writes: unknown[] = [];
  const settings = new ProductSettingsService({
    load: async () => ({maxConcurrentRuns: 1.5, localModelConcurrency: "2", memoryWarningRatio: null, memoryStaleDays: -3, diagnosticsConsent: "false", retentionDays: 11}),
    save: async (_key, value) => { writes.push(value); },
  }, {maxConcurrentRuns: 2});
  await settings.initialize();
  const current = settings.snapshot();
  assert.equal(current.maxConcurrentRuns, 2);
  assert.equal(current.localModelConcurrency, 1);
  assert.equal(current.memoryWarningRatio, 0.8);
  assert.equal(current.memoryStaleDays, 90);
  assert.equal(current.retentionDays, 11);
  assert.equal(current.diagnosticsConsent, false);
  await assert.rejects(settings.update({diagnosticsConsent: "false" as unknown as boolean}));
  for (const value of [0, 2.5, NaN, Infinity, 9, "2"]) {
    await assert.rejects(settings.update({maxConcurrentRuns: value as number}));
    await assert.rejects(settings.update({localModelConcurrency: value as number}));
  }
  for (const value of [-1, 0.5, NaN, Infinity]) await assert.rejects(settings.update({memoryStaleDays: value}));
  await assert.rejects(settings.update({memoryWarningRatio: NaN}));
  assert.equal(writes.length, 0);
  assert.deepEqual(settings.snapshot(), current);
  assert.equal((await settings.update({maxConcurrentRuns: 8})).maxConcurrentRuns, 8);
});
