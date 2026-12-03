import { ProviderTransportError } from "./provider-transport";

export interface SseFrame {
  event?: string;
  data: string;
}

/** Error frames may carry service diagnostics. Only a local classification crosses this boundary. */
export function decodeProviderFrame<T>(frame: SseFrame): T | undefined {
  if (frame.event?.trim() === "error") throw new ProviderTransportError("stream-error");
  const data = frame.data.trimStart();
  if (!data || data === "[DONE]") return undefined;
  let value;
  try {
    value = JSON.parse(data);
  } catch {
    throw new ProviderTransportError("stream-error");
  }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      value.error || value.type === "error" || value.event_type === "error") {
    throw new ProviderTransportError("stream-error");
  }
  return value as T;
}

const { readEventFrames } = require("../../../../core/sse-framing.js") as {
  readEventFrames(body: ReadableStream<Uint8Array>, options: {signal: AbortSignal}): AsyncIterable<SseFrame>;
};

export async function* readSseFrames(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncIterable<SseFrame> {
  try {
    yield* readEventFrames(body, {signal});
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw new ProviderTransportError("cancelled");
    }
    throw new ProviderTransportError("network");
  }
}
