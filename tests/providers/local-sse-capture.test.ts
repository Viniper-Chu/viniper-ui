import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { ProviderEvent } from "../../src/core/provider-contracts";
import { OpenAIChatProvider } from "../../src/features/providers/protocols/openai-chat/openai-chat-provider";
import { ProviderTransportError } from "../../src/features/providers/protocols/shared/provider-transport";
import { protocolRequest, providerOptions, testProfile } from "./protocol-test-kit";
import { join } from "node:path";
import { createNodeLocalDeployment } from "../../src/platform/runtime-host/local-deployment";

test("acceptance capture is opt-in, local and prompt scoped and preserves output frames only", async () => {
 const root=await mkdtemp(join(process.cwd(),"codex/运行残留/sse-capture-"));
 const deployment = createNodeLocalDeployment();
 const beforeDir=process.env.VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY, beforePrefix=process.env.VINIPER_LOCAL_SSE_CAPTURE_PREFIX;
 try {
  delete process.env.VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY;delete process.env.VINIPER_LOCAL_SSE_CAPTURE_PREFIX;
  assert.equal(deployment.capture(true,"fixture: test"),undefined);
  process.env.VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY=root;process.env.VINIPER_LOCAL_SSE_CAPTURE_PREFIX="fixture:";
  assert.equal(deployment.capture(false,"fixture: test"),undefined);assert.equal(deployment.capture(true,"normal user request"),undefined);
  const capture=deployment.capture(true,"fixture: test")!;
  const frame='{"choices":[{"delta":{"content":"真实输出"},"finish_reason":"stop"}]}';capture.frame(frame);capture.frame('[DONE]');
  await capture.finish('stop');
  const files=await readdir(root);assert.equal(files.length,1);
  const data=JSON.parse(await readFile(join(root,files[0]),'utf8'));
  assert.deepEqual(data.frames.map((f:any)=>f.data),[frame,'[DONE]']);assert.equal(data.finishReason,'stop');assert.equal(data.truncated,false);
  assert.ok(data.completedAt>=data.startedAt);assert.equal('request' in data,false);assert.equal('headers' in data,false);
 } finally {
  if(beforeDir===undefined)delete process.env.VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY;else process.env.VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY=beforeDir;
  if(beforePrefix===undefined)delete process.env.VINIPER_LOCAL_SSE_CAPTURE_PREFIX;else process.env.VINIPER_LOCAL_SSE_CAPTURE_PREFIX=beforePrefix;
  await rm(root,{recursive:true,force:true});
 }
});

for (const upstreamError of [false, true]) {
  test(`unwritable acceptance capture preserves the streamed ${upstreamError ? "provider error" : "answer and tool call"}`, async t => {
    const root = await mkdtemp(join(process.cwd(), "codex/运行残留/sse-stream-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, "profile.json");
    const endpoint = "http://127.0.0.1:19873/v1/chat/completions", model = "capture-fixture";
    await writeFile(file, JSON.stringify({ endpoint, api_model: model, context_tokens: 8192, compaction_trigger_tokens: 6000, output_limit: 1024, max_iterations: 8 }));
    for (const [key, value] of Object.entries({
      VINIPER_LOCAL_AGENT_PROFILE: file, VINIPER_LOCAL_SSE_CAPTURE_PREFIX: "acceptance:", VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY: root,
    })) {
      const saved = process.env[key];
      process.env[key] = value;
      t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
    }
    const profile = testProfile("openai-chat", endpoint);
    const request = protocolRequest(profile, model);
    request.currentUserText = "acceptance: 中文验收";
    const frames = [
      { choices: [{ delta: { reasoning_content: "正在核对" } }] },
      { choices: [{ delta: { content: "端点取等。" } }] },
      upstreamError ? { error: { message: "upstream fixture" } } : { choices: [{ finish_reason: "tool_calls", delta: {
        tool_calls: [{ index: 0, id: "math", function: { name: "demo.inspect", arguments: '{"topic":"端点"}' } }],
      } }] },
    ];
    assert.equal(new OpenAIChatProvider(providerOptions(profile, model)).runtimePolicyFor(model), undefined,
      "an unbound protocol client must not discover a machine profile implicitly");
    const provider = new OpenAIChatProvider({ ...providerOptions(profile, model), now: () => 2000, localDeployment: createNodeLocalDeployment(), fetchImpl: async url => {
      if (String(url).endsWith("/apply-template")) return Response.json({ prompt: "fixture" });
      if (String(url).endsWith("/tokenize")) return Response.json({ tokens: [1] });
      return new Response(frames.map(f => "data: " + JSON.stringify(f) + "\n\n").join("") + "data: [DONE]\n\n");
    } });
    const consume = async () => {
      const events: ProviderEvent[] = [];
      try {
        for await (const event of provider.stream(request, new AbortController().signal)) events.push(event);
        return { events, error: undefined };
      } catch (error) {
        assert.ok(error instanceof ProviderTransportError);
        return { events, error: error.kind };
      }
    };
    const baseline = await consume();
    assert.equal(baseline.error, upstreamError ? "stream-error" : undefined);
    assert.ok(baseline.events.some(e => e.kind === "text.delta" && e.text === "端点取等。"));
    assert.equal(baseline.events.filter(e => e.kind === "tool-call.completed").length, upstreamError ? 0 : 1);
    const captures = (await readdir(root)).filter(name => name.endsWith(".json") && name !== "profile.json");
    assert.equal(captures.length, 1);
    process.env.VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY = file;
    assert.deepEqual(await consume(), baseline);
  });
}
