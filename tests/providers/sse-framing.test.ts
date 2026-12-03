import assert from "node:assert/strict";
import test from "node:test";
import { readSseFrames } from "../../src/features/providers/protocols/shared/sse";
import { ProviderTransportError } from "../../src/features/providers/protocols/shared/provider-transport";

test("provider events accept all event-stream line endings and preserve meaningful field whitespace", async () => {
  const raw = ": keep\r\nevent: message\rdata:  一\rdata: 二\r\rdata: 三\n\ndata: 末";
  const bytes = new TextEncoder().encode(raw);
  const body = new ReadableStream<Uint8Array>({start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  }});
  const events = [];
  for await (const event of readSseFrames(body, new AbortController().signal)) events.push(event);
  assert.deepEqual(events.map(({event, data}) => [event, data]), [["message", " 一\n二"], [undefined, "三"], [undefined, "末"]]);
});

test("ending a provider stream releases the underlying source, including abort during an idle read", async () => {
  let cancellations = 0;
  const body = new ReadableStream<Uint8Array>({start(c) { c.enqueue(new TextEncoder().encode("data: {}\n\n")); },
    cancel() { cancellations++; }});
  for await (const _ of readSseFrames(body, new AbortController().signal)) break;
  assert.equal(cancellations, 1);
  assert.equal(body.locked, false);

  const abort = new AbortController();
  const idle = new ReadableStream<Uint8Array>({cancel() { cancellations++; }});
  const consuming = (async () => { for await (const _ of readSseFrames(idle, abort.signal)) assert.fail("Unexpected frame"); })();
  abort.abort();
  await assert.rejects(consuming, (error: unknown) => error instanceof ProviderTransportError && error.kind === "cancelled");
  assert.equal(cancellations, 2);
  assert.equal(idle.locked, false);
});
