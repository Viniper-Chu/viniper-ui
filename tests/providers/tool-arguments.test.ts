import assert from "node:assert/strict";
import test from "node:test";
import { AnthropicMessagesProvider } from "../../src/features/providers/protocols/anthropic-messages/anthropic-messages-provider";
import { GeminiInteractionsProvider } from "../../src/features/providers/protocols/gemini-interactions/gemini-interactions-provider";
import { OpenAIResponsesProvider } from "../../src/features/providers/protocols/openai-responses/openai-responses-provider";
import { protocolRequest, providerOptions, runProtocolToolLoop, testProfile, withProtocolFake } from "./protocol-test-kit";
import { encodeProviderToolName } from "../../src/features/providers/protocols/shared/tool-name-projection";

const fixtures = [
  {
    protocol: "anthropic-messages", Provider: AnthropicMessagesProvider,
    frames: [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "bad", name: encodeProviderToolName("demo.inspect"), input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"topic":' } },
      { type: "content_block_stop", index: 0 },
    ],
    final: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "已处理" } },
  },
  {
    protocol: "gemini-interactions", Provider: GeminiInteractionsProvider,
    frames: [
      { event_type: "step.start", index: 0, step: { type: "function_call", id: "bad", name: "demo.inspect", arguments: [] } },
      { event_type: "step.stop", index: 0 },
    ],
    final: { event_type: "step.delta", index: 0, delta: { type: "text", text: "已处理" } },
  },
  {
    protocol: "openai-responses", Provider: OpenAIResponsesProvider,
    frames: [{ type: "response.output_item.done", item: { type: "function_call", call_id: "bad", id: "item", name: "demo.inspect", arguments: '{"topic":' } }],
    final: { type: "response.output_text.delta", delta: "已处理" },
  },
] as const;

for (const fixture of fixtures) {
  test(fixture.protocol + " rejects malformed tool input before execution and supplies a usable retry history", async () => {
    await withProtocolFake((_, index) => {
      if (index === 0) return fixture.frames.map(data => ({ data }));
      const final = { data: fixture.final };
      return fixture.protocol === "gemini-interactions"
        ? [{ data: { event_type: "step.start", index: 0, step: { type: "model_output" } } }, final]
        : [final];
    }, async (endpoint, requests) => {
      const profile = testProfile(fixture.protocol, endpoint);
      const outcome = await runProtocolToolLoop(new fixture.Provider(providerOptions(profile)), protocolRequest(profile));
      const call = outcome.projected.find(event => event.kind === "tool-call.completed");
      assert.ok(call?.kind === "tool-call.completed");
      assert.equal(call.call.argumentsError, "invalid-json");
      assert.deepEqual(outcome.executedCallIds, []);
      assert.equal(outcome.result.assistantText, "已处理");
      assert.equal(requests.length, 2);
      assert.match(JSON.stringify(requests[1].body), /未执行/u);
      const input = requests[1].body.input as { type: string; arguments?: unknown }[] | undefined;
      if (fixture.protocol === "openai-responses") assert.equal(input?.find(item => item.type === "function_call")?.arguments, "{}");
      if (fixture.protocol === "gemini-interactions") assert.deepEqual(input?.find(item => item.type === "function_call")?.arguments, {});
    });
  });
}
