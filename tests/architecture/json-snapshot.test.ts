import { strict as assert } from "node:assert";
import { test } from "node:test";
import { cloneJson, cloneOptionalJson } from "../../src/core/json-snapshot";

test("JSON snapshots detach nested DTOs and retain the stored wire representation", () => {
  const input = { values: [undefined, 1], absent: undefined, item: { count: 2 } };
  const snapshot = cloneJson(input);
  assert.deepEqual(snapshot, { values: [null, 1], item: { count: 2 } });
  input.item.count = 3;
  assert.equal(snapshot.item.count, 2);
  assert.throws(() => cloneJson(undefined));
  assert.equal(cloneOptionalJson(undefined), undefined);
  assert.equal(cloneOptionalJson(null), null);
  assert.throws(() => cloneOptionalJson(1n), TypeError);
});
