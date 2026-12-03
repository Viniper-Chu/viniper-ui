/* The desktop renderer and provider adapters consume the same event-stream framing. */
(function (root) {
  "use strict";

  async function* readEventFrames(body, { signal, onReader, maxCharacters = Infinity } = {}) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let line = "", fields = [], event, fieldSize = 0, afterCR = false, ended = false;

    function takeFrame() {
      const frame = fields.length ? { event, data: fields.join("\n") } : null;
      fields = [];
      event = undefined;
      fieldSize = 0;
      return frame;
    }

    function finishLine() {
      if (!line) return takeFrame();
      const colon = line.indexOf(":");
      const name = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      line = "";
      if (name === "event") event = value;
      if (name === "data") {
        fieldSize += value.length + (fields.length ? 1 : 0);
        fields.push(value);
      }
      return null;
    }

    function* consume(text) {
      for (const [part] of text.matchAll(/[^\r\n]+|\r|\n/g)) {
        if (afterCR && part === "\n") { afterCR = false; continue; }
        afterCR = part === "\r";
        if (afterCR || part === "\n") {
          const frame = finishLine();
          if (frame) yield frame;
        } else {
          line += part;
          if (fieldSize + line.length > maxCharacters) throw new Error("Agent event exceeds the transport limit");
        }
      }
    }

    let cancellation;
    const cancel = () => { cancellation ??= reader.cancel().catch(() => {}); };
    try {
      signal?.addEventListener("abort", cancel, { once: true });
      onReader?.(reader);
      while (true) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        signal?.throwIfAborted();
        for (const frame of consume(decoder.decode(value, { stream: !done }))) {
          signal?.throwIfAborted();
          yield frame;
        }
        if (done) break;
      }
      // Existing local and provider streams support a final record without a blank line.
      if (line) finishLine();
      const last = takeFrame();
      if (last) yield last;
      ended = true;
    } finally {
      signal?.removeEventListener("abort", cancel);
      // A tee can defer its cancellation promise until its other consumer finishes.
      if (!ended) cancel();
      reader.releaseLock();
    }
  }

  if (typeof module === "object" && module.exports) module.exports = { readEventFrames };
  else root.ViniperEventStream = { readEventFrames };
})(globalThis);
