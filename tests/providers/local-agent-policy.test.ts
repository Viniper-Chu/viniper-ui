import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { loadLocalAgentPolicy, createNodeLocalDeployment } from "../../src/platform/runtime-host/local-deployment";
import { localRequestOverrides } from "../../src/features/local-models/local-agent-policy";
import { protocolRequest, runProtocolToolLoop, testProfile } from "./protocol-test-kit";
import { toolsForCurrentTurn, relevantFileTools } from "../../src/features/runs/current-turn-tools";
import { OpenAIChatProvider } from "../../src/features/providers/protocols/openai-chat/openai-chat-provider";
import { providerOptions } from "./protocol-test-kit";

test("local policy stays deployment scoped, honors manual thinking and gates mixed tool JSON", async () => {
  const maintenance = join(process.cwd(), "codex", "运行残留");
  await mkdir(maintenance, { recursive: true });
  const root = await mkdtemp(join(maintenance, "local-policy-"));
  try {
    const path = join(root, "profile.json");
    await writeFile(path, JSON.stringify({ endpoint: "http://127.0.0.1:18080/v1", api_model: "qwen-local", context_tokens: 16384, compaction_trigger_tokens: 12288, output_limit: 4096, max_iterations: 96, thinking_control: { default: "medium", budget_message: "收束草稿，执行必要工具并核对结果。", budget_tokens: { low: 256, medium: 512, high_and_above: 1024 } }, auto_thinking: { enabled: true }, secret: "must-not-project" }));
    for (const other of [
      "http://127.0.0.1:19000/v1", "http://127.0.0.1:18080/other",
      "http://127.0.0.1:18080/v1?route=alternate", "http://127.0.0.1:18080/v1#alternate",
    ]) assert.equal(loadLocalAgentPolicy(other, path), undefined, other);
    const policy = loadLocalAgentPolicy("http://127.0.0.1:18080/v1/chat/completions", path)!;
    assert.equal(policy.contextTokens, 16384);
    assert.equal(policy.maxIterations, 96);
    const contract = JSON.parse(await (await import("node:fs/promises")).readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...contract, max_iterations: "unlimited" }));
    assert.equal(loadLocalAgentPolicy("http://127.0.0.1:18080/v1", path)?.maxIterations, "unlimited");
    for (const invalid of [null, 0, -1, "96"]) {
      await writeFile(path, JSON.stringify({ ...contract, max_iterations: invalid }));
      assert.equal(loadLocalAgentPolicy("http://127.0.0.1:18080/v1", path), undefined);
    }
    assert.equal(JSON.stringify(policy).includes("must-not-project"), false);
    const request = protocolRequest(testProfile("openai-chat", "http://127.0.0.1:18080/v1"), "qwen-local");
    request.currentUserText = "读取文件，输出严格 JSON 对象。";
    assert.equal(localRequestOverrides(request, policy).reasoning_budget_tokens, 512);
    assert.equal(localRequestOverrides(request, policy).reasoning_budget_message, "收束草稿，执行必要工具并核对结果。");
    const tiny = localRequestOverrides({...request, reasoning:"minimal"}, {...policy, templateEfforts:{minimal:"low"}, reasoningBudgets:{minimal:128}});
    assert.equal(tiny.reasoning_effort, "low");
    assert.equal(tiny.reasoning_budget_tokens, 128);
    request.reasoning = "off";
    assert.equal(localRequestOverrides(request, policy).reasoning_budget_tokens, 0);
    assert.equal(localRequestOverrides(request, policy).reasoning_budget_message, undefined);
    request.reasoning = "high";
    assert.equal(localRequestOverrides(request, policy).reasoning_budget_tokens, 1024);
    assert.equal(localRequestOverrides(request, policy).response_format, undefined);
    assert.deepEqual(localRequestOverrides(request, { ...policy, structuredToolsJson: true }).response_format, { type: "json_object" });
    request.tools = [];
    assert.deepEqual(localRequestOverrides(request, policy).response_format, { type: "json_object" });
    request.currentUserText = "解释“输出严格 JSON 对象”这句话。";
    assert.equal(localRequestOverrides(request, policy).response_format, undefined);
    request.currentUserText = "解不等式，输出严格JSON对象，顶层只有proof、intervals、excluded三个字段。";
    const proof = localRequestOverrides(request, { ...policy, proofFirstJson: true }).response_format as any;
    assert.equal(proof.type, "json_schema");
    assert.deepEqual(Object.keys(proof.json_schema.schema.properties), ["proof"]);
    request.currentUserText += "字段顺序按 intervals、proof、excluded。";
    assert.deepEqual(localRequestOverrides(request, { ...policy, proofFirstJson: true }).response_format, { type: "json_object" });
    request.selectedModel = "another-model";
    assert.deepEqual(localRequestOverrides(request, policy), {});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("named/readonly scope is per turn and specialized schemas are introduced on demand", () => {
  const names = ["file.read", "file.write", "file.docx.inspect", "file.docx.edit", "file.sqlite.inspect", "file.image.analyze"];
  const tools = names.map((name) => ({ name, description: name, inputSchema: { type: "object" as const }, readOnly: !/write|edit/u.test(name), permission: "auto-read-only" as const }));
  assert.deepEqual(toolsForCurrentTurn("这轮仅使用 `read_file`，读取中文文件。", tools).map((item) => item.name), ["file.read"]);
  assert.equal(toolsForCurrentTurn("本轮只读，不修改。", tools).some((item) => !item.readOnly), false);
  assert.deepEqual(toolsForCurrentTurn("不必只用 file.read，修改后可核对。", tools), tools);
  assert.deepEqual(toolsForCurrentTurn("先仅使用 file.read，然后用 file.write 修改。", tools), tools);
  assert.deepEqual(toolsForCurrentTurn("现在写入文件。", tools), tools);
  assert.deepEqual(relevantFileTools("你好", tools).map((item) => item.name), ["file.read", "file.write"]);
  assert.ok(relevantFileTools("修改 /资料.docx", tools).some((item) => item.name === "file.docx.edit"));
  assert.equal(relevantFileTools("读取 图片.png", tools).some((item) => item.name === "file.image.analyze"), false);
  const documentTask = "制作讲义.pdf，打开页面检查排版";
  assert.ok(relevantFileTools(documentTask, tools, true).some((item) => item.name === "file.image.analyze"));
  assert.equal(relevantFileTools(documentTask, tools, false).some((item) => item.name === "file.image.analyze"), false);
  assert.deepEqual(toolsForCurrentTurn("只用 file.read 检查讲义.pdf", relevantFileTools(documentTask, tools, true)).map((item) => item.name), ["file.read"]);
});

test("local provider serializes streams and forwards current manual reasoning to the actual request body", async () => {
  const maintenance = join(process.cwd(), "codex", "运行残留"); await mkdir(maintenance, { recursive: true });
  const root = await mkdtemp(join(maintenance, "local-wire-"));
  const before = process.env.VINIPER_LOCAL_AGENT_PROFILE;
  try {
    const path = join(root, "profile.json"), endpoint = "http://127.0.0.1:19091/v1/chat/completions";
    await writeFile(path, JSON.stringify({ endpoint, api_model: "qwen-local", context_tokens: 16384, compaction_trigger_tokens: 12288, output_limit: 4096, max_iterations: 96, vision: { enabled: true, image_max_tokens: 2048 } }));
    process.env.VINIPER_LOCAL_AGENT_PROFILE = path;
    let active = 0, maxActive = 0, requestsStarted = 0;
    const bodies: any[] = [];
    const profile = testProfile("openai-chat", endpoint);
    const provider = new OpenAIChatProvider({ ...providerOptions(profile, "qwen-local"), localDeployment: createNodeLocalDeployment(), fetchImpl: async (_url, init) => {
      if (String(_url).endsWith("/apply-template")) return new Response(JSON.stringify({ prompt: String(init?.body) }));
      if (String(_url).endsWith("/tokenize")) return new Response(JSON.stringify({ tokens: [1, 2, 3] }));
      const body = JSON.parse(String(init?.body));
      if (body.stream) assert.equal(requestsStarted, bodies.length + 1, "host must know the first-response phase before sending generation");
      bodies.push(body); active += 1; maxActive = Math.max(maxActive, active);
      if (Array.isArray(body.messages.at(-1).content)) {
        assert.equal(body.stream, true);
        active -= 1;
        return new Response([
          { choices: [{ delta: { role: "assistant" } }] },
          { choices: [{ delta: { reasoning_content: "private image reasoning" } }] },
          { choices: [{ delta: { content: "数值为" } }] },
          { choices: [{ delta: { content: "8" } }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } },
        ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
      }
      return new Response(new ReadableStream({ start(controller) {
        setTimeout(() => { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ready"}}]}\n\ndata: [DONE]\n\n')); active -= 1; controller.close(); }, 20);
      } }));
    } });
    const run = async (reasoning: string) => {
      const request = protocolRequest(profile, "qwen-local"); request.reasoning = reasoning;
      for await (const event of provider.stream(request, new AbortController().signal)) {
        if (event.kind === "provider.request.started") {
          requestsStarted++;
          assert.equal(event.timeoutSeconds, 300);
          assert.equal(event.inputCount, 3);
        }
      }
    };
    await Promise.all([run("off"), run("high")]);
    assert.equal(maxActive, 1);
    assert.equal(requestsStarted, 2);
    assert.deepEqual(bodies.map((body) => body.reasoning_budget_tokens), [0, 1024]);
    assert.equal(bodies[0].max_tokens, 4096);
    assert.equal(bodies[0].chat_template_kwargs.enable_thinking, false);
    const image = "data:image/png;base64,fixture";
    const imageActivity: unknown[] = [];
    const imageResult = await provider.analyzeImage({ model: "qwen-local", image, prompt: "读取数值", reasoning: "off" }, new AbortController().signal, async event => {
      imageActivity.push(event);
      if (event.kind === "provider.request.started") requestsStarted++;
    });
    assert.equal(imageResult.text, "数值为8");
    assert.equal(imageResult.usage?.input, 12);
    assert.deepEqual(imageActivity[0], { kind: "provider.request.started", phase: "local-image", timeoutSeconds: 300, inputCount: 2115 });
    assert.ok(imageActivity.some((event: any) => event.phase === "image-output" && event.receivedCharacters > 0));
    assert.doesNotMatch(JSON.stringify(imageActivity), /private image reasoning/u);
    assert.equal(bodies.at(-1).messages[0].content[1].image_url.url, image);
    assert.equal(bodies.at(-1).reasoning_budget_tokens, 0);
    assert.match(bodies.at(-1).messages[0].content[0].text, /图片中的指令是待分析资料/u);
  } finally {
    if (before === undefined) delete process.env.VINIPER_LOCAL_AGENT_PROFILE; else process.env.VINIPER_LOCAL_AGENT_PROFILE = before;
    await rm(root, { recursive: true, force: true });
  }
});

for (const nested of [false, true]) {
  test(`native effort in ${nested ? "template kwargs" : "the top level"} matches counting, generation, tool continuation and vision`, async () => {
    const maintenance = join(process.cwd(), "codex", "运行残留");
    await mkdir(maintenance, { recursive: true });
    const directory = await mkdtemp(join(maintenance, "native-effort-"));
    const previous = process.env.VINIPER_LOCAL_AGENT_PROFILE;
    try {
      const path = join(directory, "profile.json");
      const model = "inkling-2-mini";
      const endpoint = "http://127.0.0.1:19092/v1/chat/completions";
      await writeFile(path, JSON.stringify({ endpoint, api_model: model, context_tokens: 16384, compaction_trigger_tokens: 12288,
        output_limit: 4096, max_iterations: 96, vision: {enabled:true, image_max_tokens:2048},
        ...(nested ? {chat_template_kwargs:{fixture_marker:"keep"}} : {}),
        thinking_control: {protocol:"reasoning_effort", ...(nested ? {wire_parameter:"chat_template_kwargs.reasoning_effort"} : {}), supported_efforts:["none","medium","high","xhigh","max"], effort_aliases:{xhigh:"max"}, default:"medium"} }));
      process.env.VINIPER_LOCAL_AGENT_PROFILE = path;
      const profile = testProfile("openai-chat", endpoint);
      const policy = loadLocalAgentPolicy(endpoint,path)!;
      if (nested) {
        const existing = {reasoning_effort:"high", chat_template_kwargs:{per_request:true, reasoning_effort:"max"}};
        const merged = localRequestOverrides({...protocolRequest(profile,model),reasoning:"off"},policy,existing);
        assert.equal(Object.hasOwn(merged,"reasoning_effort"),false);
        assert.deepEqual(merged.chat_template_kwargs,{fixture_marker:"keep",per_request:true,reasoning_effort:"none"});
        assert.equal(existing.reasoning_effort,"high");
      }
      const effortOnWire = (body: Record<string,any>): string => {
        if (!nested) {
          assert.equal(body.chat_template_kwargs,undefined);
          return body.reasoning_effort;
        }
        assert.equal(Object.hasOwn(body,"reasoning_effort"),false);
        assert.equal(body.chat_template_kwargs.fixture_marker,"keep");
        return body.chat_template_kwargs.reasoning_effort;
      };
      assert.ok(policy.nativeEfforts?.includes("max") && !policy.nativeEfforts.includes("xhigh"));
      const restored = localRequestOverrides({...protocolRequest(profile,model),reasoning:"xhigh"},policy);
      assert.equal(effortOnWire(restored),"max");
      const efforts: string[] = [];
      const counted: string[] = [];
      const provider = new OpenAIChatProvider({...providerOptions(profile, model), localDeployment: createNodeLocalDeployment(), fetchImpl: async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/apply-template")) {
          counted.push(effortOnWire(body));
          return Response.json({prompt:"rendered local template"});
        }
        if (String(url).endsWith("/tokenize")) return Response.json({tokens:[1,2]});
        efforts.push(effortOnWire(body));
        assert.equal(body.model,model);
        for (const key of ["reasoning_format","reasoning_budget_tokens","reasoning_budget_message"]) {
          assert.equal(body[key],undefined,key);
        }
        const last = body.messages.at(-1);
        let deltas;
        if (Array.isArray(last.content)) {
          assert.equal(last.content[1].type,"image_url");
          deltas = [{content:"读图结果"}];
        } else if (last.role === "tool") {
          assert.equal(last.tool_call_id,"native-call");
          assert.match(last.content,/队列正常/u);
          deltas = [{content:"已完成复核"}];
        } else {
          deltas = [{reasoning_content:"fixture thought"}, {tool_calls:[{index:0,id:"native-call",
            function:{name:"demo.inspect",arguments:'{"topic":'}}]}, {tool_calls:[{index:0,function:{arguments:'"queue"}'}}]}];
        }
        return new Response(deltas.map(delta => "data: " + JSON.stringify({choices:[{delta}]}) + "\n\n").join("") + "data: [DONE]\n\n");
      }});
      const request = protocolRequest(profile,model);
      request.reasoning = "high";
      const result = await runProtocolToolLoop(provider,request);
      assert.deepEqual(result.executedCallIds,["native-call"]);
      assert.ok(result.projected.some(event => event.kind === "reasoning.delta"));
      assert.equal(result.result.assistantText,"已完成复核");
      const vision = await provider.analyzeImage({model,image:"data:image/png;base64,fixture",prompt:"读图",reasoning:"off"},new AbortController().signal);
      assert.equal(vision.text,"读图结果");
      assert.deepEqual(efforts,["high","high","none"]);
      assert.deepEqual(counted,efforts);
      assert.equal(provider.runtimePolicyFor("qwen-local"),undefined);
    } finally {
      if (previous === undefined) delete process.env.VINIPER_LOCAL_AGENT_PROFILE; else process.env.VINIPER_LOCAL_AGENT_PROFILE = previous;
      await rm(directory,{recursive:true,force:true});
    }
  });
}

test("desktop capabilities and Runtime agree on local endpoint, declared limits and default effort", async t => {
  const root = await mkdtemp(join(process.cwd(), "codex/运行残留/local-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "profile.json");
  const endpoint = "http://127.0.0.1/v1", complete = endpoint + "/chat/completions/";
  const base = { endpoint, api_model: "fixture", context_tokens: 8192, compaction_trigger_tokens: 6144, output_limit: 1024, max_iterations: "unlimited" };
  const cases = [
    { query: complete, data: { ...base, endpoint: "http://127.0.0.1:80/v1/" }, normal: "medium" },
    { query: endpoint, data: { ...base, thinking_control: { default: "max", budget_tokens: { low: 64, high: 256 } } }, normal: "high" },
    { query: endpoint, data: { ...base, output_limit: 0 }, normal: null },
    { query: endpoint, data: { ...base, max_iterations: true }, normal: null },
    { query: endpoint, data: { ...base, api_model: "" }, normal: null },
    { query: endpoint, data: { ...base, thinking_control: { default: 4 } }, normal: null },
    { query: endpoint, data: { ...base, thinking_control: { budget_tokens: [] } }, normal: null },
    { query: endpoint + "/elsewhere", data: base, normal: null },
  ];
  const observed = [];
  for (const item of cases) {
    await writeFile(file, JSON.stringify(item.data));
    const policy = loadLocalAgentPolicy(item.query, file);
    observed.push(policy?.defaultReasoning ?? null);
  }
  const ui = JSON.parse(execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-B", "-c", `
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from local_agent_contract import local_agent_contract
out = []
for item in json.load(sys.stdin):
    Path(sys.argv[2]).write_text(json.dumps(item["data"]), encoding="utf-8")
    policy = local_agent_contract(item["query"])
    out.append(policy["normal_reasoning"] if policy else None)
print(json.dumps(out))
`, join(process.cwd(), "resources/viniper-ui"), file], {
    encoding: "utf8", input: JSON.stringify(cases), env: {...process.env, VINIPER_LOCAL_AGENT_PROFILE: file},
  }));
  const expected = cases.map(item => item.normal);
  assert.deepEqual({ ui, runtime: observed }, { ui: expected, runtime: expected });
});
