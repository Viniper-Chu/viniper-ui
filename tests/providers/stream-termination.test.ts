import assert from "node:assert/strict";
import test from "node:test";
import { AnthropicMessagesProvider } from "../../src/features/providers/protocols/anthropic-messages/anthropic-messages-provider";
import { GeminiInteractionsProvider } from "../../src/features/providers/protocols/gemini-interactions/gemini-interactions-provider";
import { OpenAIResponsesProvider } from "../../src/features/providers/protocols/openai-responses/openai-responses-provider";
import { OpenAIChatProvider } from "../../src/features/providers/protocols/openai-chat/openai-chat-provider";
import { SenseNovaProvider } from "../../src/features/providers/protocols/sensenova/sensenova-provider";
import { encodeProviderToolName } from "../../src/features/providers/protocols/shared/tool-name-projection";
import { protocolRequest, providerOptions, runProtocolToolLoop, testProfile, withProtocolFake } from "./protocol-test-kit";

const incompleteCases = [
  {protocol: "anthropic-messages", Provider: AnthropicMessagesProvider,
    text: {type: "content_block_delta", delta: {type: "text_delta", text: "尚未交付"}},
    call: [
      {type: "content_block_start", index: 0, content_block: {type: "tool_use", id: "cut", name: encodeProviderToolName("demo.inspect"), input: {topic: "closed"}}},
      {type: "content_block_stop", index: 0},
    ],
    end: {type: "message_delta", delta: {stop_reason: "max_tokens"}},
    final: {type: "content_block_delta", delta: {type: "text_delta", text: "已收到失败回执"}},
  },
  {protocol: "openai-responses", Provider: OpenAIResponsesProvider,
    text: {type: "response.output_text.delta", delta: "尚未交付"},
    call: [{type: "response.output_item.done", item: {type: "function_call", id: "item", call_id: "cut", name: "demo.inspect", arguments: '{"topic":"closed"}'}}],
    end: {type: "response.incomplete", response: {id: "incomplete", status: "incomplete", incomplete_details: {reason: "max_output_tokens"}}},
    final: {type: "response.output_text.delta", delta: "已收到失败回执"},
  },
] as const;

for (const f of incompleteCases) {
  test(f.protocol + " honors a late output limit for text and syntactically complete tool calls", async () => {
    await withProtocolFake(() => [{data: f.text}, {data: f.end}], async endpoint => {
      const profile = testProfile(f.protocol, endpoint);
      await assert.rejects(runProtocolToolLoop(new f.Provider(providerOptions(profile)), protocolRequest(profile)), /回复尚不完整/u);
    });
    await withProtocolFake((_, index) => index === 0 ? [...f.call, f.end].map(data => ({data})) : [{data: f.final}], async (endpoint, requests) => {
      const profile = testProfile(f.protocol, endpoint);
      const {result, executedCallIds, appendedHistory} = await runProtocolToolLoop(new f.Provider(providerOptions(profile)), protocolRequest(profile));
      assert.deepEqual(executedCallIds, []);
      assert.equal(result.assistantText, "已收到失败回执");
      assert.equal(requests.length, 2);
      const call = appendedHistory.flatMap(entry => entry.items).find(item => item.type === "tool-call");
      assert.ok(call?.type === "tool-call" && call.argumentsError === "output-limit");
      assert.match(JSON.stringify(requests[1].body), /输出上限.*未执行/u);
    });
  });
}

test("an output-limited call can be corrected using the same call ID without repeating an executed tool", async () => {
  const f = incompleteCases[0];
  await withProtocolFake((_, index) => {
    if (index === 0 || index === 2) return [...f.call, f.end].map(data => ({data}));
    if (index === 1 || index === 3) return f.call.map(data => ({data}));
    return [{data: f.final}];
  }, async endpoint => {
    const profile = testProfile(f.protocol, endpoint);
    const {executedCallIds, appendedHistory} = await runProtocolToolLoop(new f.Provider(providerOptions(profile)), protocolRequest(profile));
    assert.deepEqual(executedCallIds, ["cut"]);
    const results = appendedHistory.flatMap(entry => entry.items).filter(item => item.type === "tool-result");
    assert.deepEqual(results.map(item => Boolean(item.isError)), [true, false, true, false]);
  });
});

const partial = "这只是前半句";
const error = {message: "private-upstream-detail"};
for (const f of [
  {protocol: "openai-responses", Provider: OpenAIResponsesProvider, frames: [{type: "response.output_text.delta", delta: partial}, {type: "response.failed", response: {status: "failed", error}}]},
  {protocol: "anthropic-messages", Provider: AnthropicMessagesProvider, frames: [{type: "content_block_delta", delta: {type: "text_delta", text: partial}}, {type: "error", error}]},
  {protocol: "gemini-interactions", Provider: GeminiInteractionsProvider, frames: [{event_type: "step.start", index: 0, step: {type: "model_output"}}, {event_type: "step.delta", index: 0, delta: {type: "text", text: partial}}, {event_type: "error", error}]},
  {protocol: "openai-chat", Provider: OpenAIChatProvider, frames: [{choices: [{delta: {content: partial}}]}, {error}]},
  {protocol: "sensenova", Provider: SenseNovaProvider, frames: [{data: {delta: {content: partial}}}, {error}]},
] as const) {
  test(f.protocol + " fails a streamed run after partial text, without repeating the request or exposing the error body", async () => {
    await withProtocolFake(() => f.frames.map(data => ({data})), async (endpoint, requests) => {
      const profile = testProfile(f.protocol, endpoint);
      await assert.rejects(runProtocolToolLoop(new f.Provider(providerOptions(profile)), protocolRequest(profile)), error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Provider/u);
        assert.doesNotMatch(error.message, /private-upstream-detail/u);
        return true;
      });
      assert.equal(requests.length, 1);
    });
  });
}
