import assert from "node:assert/strict";
import { test } from "node:test";
import { SerialOperations } from "../../src/core/serial-operations";

test("operations run in order after success and failure; settlement never carries the returned value", async () => {
  const queue = new SerialOperations();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const order: number[] = [];
  const first = queue.run(async () => { await gate; order.push(1); return [1, 2]; });
  const second = queue.run(() => { order.push(2); throw new Error("failed edit"); });
  const third = queue.run(() => { order.push(3); return "done"; });
  const settled = queue.settled();
  assert.deepEqual(order, []);
  release();
  assert.deepEqual(await first, [1, 2]);
  await assert.rejects(second, /failed edit/);
  assert.equal(await third, "done");
  assert.equal(await settled, undefined);
  assert.deepEqual(order, [1, 2, 3]);
});
