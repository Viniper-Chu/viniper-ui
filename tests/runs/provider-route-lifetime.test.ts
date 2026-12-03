import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createHarnessApplication } from "../../src/platform/bootstrap/create-harness-application";
import { withProtocolFake } from "../providers/protocol-test-kit";

function createRouteHarness(root: string, project: string, maxConcurrentRuns?: number) {
  const values = new Map<string, string>();
  return createHarnessApplication({
    dataRoot: join(root, "data"), assetsRoot: join(root, "assets"), workingDirectory: project, maxConcurrentRuns,
    secretVault: {
      isEncryptionAvailable: () => true,
      isConfigured: async id => values.has(id),
      readSecret: async id => values.get(id) ?? null,
      setSecret: async (id, value) => { values.set(id, value); },
      deleteSecret: async id => { values.delete(id); },
    },
  });
}

test("started run keeps its endpoint through preparation and a tool continuation while a new run selects the new endpoint", {timeout: 18000}, async t => {
  const root = await mkdtemp(join(process.cwd(), "codex/运行残留/run-route-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const project = join(root, "project"), file = join(project, "条件.txt");
  await mkdir(project);
  await writeFile(file, "端点取等");
  const reply = (content: string) => [{data:{choices:[{delta:{content}, finish_reason:"stop"}]}}];
  await withProtocolFake((_, i) => i ? reply("A 定稿") : [{ data: { choices: [{ finish_reason:"tool_calls", delta:{tool_calls:[
    {index:0, id:"read-condition", function:{name:"file.read", arguments:JSON.stringify({path:file})}},
  ]} }] } }], async (first, receivedA) => {
    await withProtocolFake(() => reply("B 定稿"), async (second, receivedB) => {
      const bundle = await createRouteHarness(root, project);
      const app = bundle.application, profile = "openai-compatible", model = "route-fixture";
      const configure = (endpoint: string) => app.setProviderManualModel(profile, model, {endpoint, capabilities:{stream:true,tools:true}});
      const send = (sessionId: string, text: string) => app.send({ sessionId, text, selectedModel:model, permissionMode:"full", attachments:[] });
      let enter!: () => void, release!: () => void;
      const preparing = new Promise<void>(r=>{enter=r;}), gate = new Promise<void>(r=>{release=r;});
      try {
        await configure(first);
        await app.saveProviderSecret(profile, "api-key", "local-fixture");
        const old = await app.createProjectSession(project), fresh = await app.createProjectSession(project);
        for (const session of [old, fresh]) {
          assert.equal(await app.setProviderModel(session.id,profile,model), true);
          await app.setPermissionMode(session.id,"full");
        }
        const prepare = bundle.workspaceService.prepare.bind(bundle.workspaceService);
        t.mock.method(bundle.workspaceService, "prepare", async (input: Parameters<typeof prepare>[0]) => {
          enter(); await gate; return prepare(input);
        });
        await send(old.id, "只用 file.read 读取 " + file);
        await preparing;
        await configure(second);
        release();
        await bundle.runtime.flushPersistence();
        await send(fresh.id,"本轮不使用工具，直接回答。");
        await bundle.runtime.flushPersistence();
        assert.equal(receivedA.length, 2);
        assert.equal(receivedB.length, 1);
        const messages = receivedA[1].body.messages as Array<{role:string;content:unknown}>;
        assert.ok(messages.some(m=>m.role==="tool" && String(m.content).includes("端点取等")));
        assert.equal(bundle.runtime.getSession(old.id)?.messages.at(-1)?.text,"A 定稿");
        assert.equal(bundle.runtime.getSession(fresh.id)?.messages.at(-1)?.text,"B 定稿");
      } finally { release(); await app.dispose(); }
    });
  });
});

test("after cancellation a capacity-queued native turn uses its submitted capabilities and endpoint", { timeout: 18000 }, async t => {
  const root = await mkdtemp(join(process.cwd(), "codex/运行残留/queued-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reply = [{ data: { choices: [{ delta: { content: "完成" }, finish_reason: "stop" }] } }];
  await withProtocolFake(() => reply, async (first, requestsA) => {
    await withProtocolFake(() => reply, async (second, requestsB) => {
      const { application: app, runtime } = await createRouteHarness(root, root, 1);
      const profile = "openai-compatible";
      try {
        await app.prepareHostRoute(profile, "cancel", { endpoint: first }, "test-only");
        const blocker = await app.createProjectSession(root);
        const queued = await app.createProjectSession(root);
        assert.ok(await app.setProviderModel(blocker.id, profile, "cancel"));
        const send = (session: typeof queued) => ({ sessionId: session.id, text: "本轮直接回答。", selectedModel: session.selectedModel,
          permissionMode: session.permissionMode, attachments: [], origin: { kind: "user" as const } });
        await app.send(send(runtime.getSession(blocker.id)!));
        const route = await app.prepareHostRoute(profile, "queued-model", { endpoint: first, capabilities: { reasoning: true, cache: true } }, "");
        assert.ok(route);
        // The host may still be creating the session when a later submitter edits the registry.
        await app.setProviderEndpoint(profile, second);
        assert.equal(await app.setProviderModel(queued.id, profile, route.modelId), false);
        assert.ok(await runtime.setProviderModel(queued.id, profile, route.modelId, route));
        assert.equal((await runtime.send(send(runtime.getSession(queued.id)!), route)).queued, true);
        assert.deepEqual(runtime.listRuns(queued.id).at(-1)?.routing?.capabilities, route.provider.descriptor.capabilities);
        const changed = await app.prepareHostRoute(profile, "queued-model", { endpoint: second, capabilities: { reasoning: false, cache: false } }, "");
        assert.ok(changed);
        assert.notDeepEqual(route.provider.descriptor.capabilities, changed.provider.descriptor.capabilities);
        assert.equal(await app.cancel(blocker.id), true);
        await runtime.flushPersistence();
        assert.equal(runtime.listRuns(blocker.id).at(-1)?.status, "cancelled");
        const completed = runtime.listRuns(queued.id).at(-1);
        assert.equal(completed?.status, "completed");
        assert.deepEqual(completed.routing?.capabilities, route.provider.descriptor.capabilities);
        assert.equal(completed.routing?.fallback, false);
        assert.ok(requestsA.some(({ body }) => body.model === "queued-model"));
        assert.equal(requestsB.length, 0);

        await app.send(send(runtime.getSession(queued.id)!));
        await runtime.flushPersistence();
        assert.equal(requestsB.length, 1);
        assert.deepEqual(runtime.listRuns(queued.id).at(-1)?.routing?.capabilities, changed.provider.descriptor.capabilities);
      } finally { await app.dispose(); }
    });
  });
});

test("two saved models on one endpoint apply their own tool switches independent of the default model", async t => {
  const root = await mkdtemp(join(process.cwd(), "codex/运行残留/model-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "条件.txt");
  await writeFile(file, "只在右端取等");
  const tool = { index: 0, id: "read-math", function: { name: "file.read", arguments: JSON.stringify({ path: file }) } };
  await withProtocolFake(({ body }, index) => [{
    data: { choices: [body.model === "work-model" && index === 0
      ? { delta: { tool_calls: [tool] }, finish_reason: "tool_calls" }
      : { delta: { content: "已核对" }, finish_reason: "stop" }] },
  }], async (endpoint, captured) => {
    const { application: app, runtime } = await createRouteHarness(root, root);
    const profile = "openai-compatible";
    try {
      const selectDefault = (model: string, tools: boolean) => app.setProviderManualModel(profile, model, {
        endpoint, capabilities: { tools, stream: true },
      });
      await selectDefault("work-model", true);
      await app.saveProviderSecret(profile, "api-key", "fixture-only");
      await selectDefault("text-model", false);
      const session = await app.createProjectSession(root);
      await app.setPermissionMode(session.id, "full");
      const run = async (model: string, text: string) => {
        assert.ok(await app.setProviderModel(session.id, profile, model));
        assert.deepEqual(await app.send({ sessionId: session.id, selectedModel: model, permissionMode: "full", text, attachments: [] }), { accepted: true, queued: false });
        await runtime.flushPersistence();
        return runtime.listRuns(session.id).at(-1)!;
      };
      const first = await run("work-model", "用 file.read 读取 " + file);
      assert.equal(first.status, "completed");
      assert.ok(first.routing?.capabilities.includes("tools"));
      const schemas = captured[0].body.tools;
      assert.ok(Array.isArray(schemas) && schemas.length > 0);
      assert.ok((captured[1].body.messages as Array<{ role: string; content: string }>).some(
        m => m.role === "tool" && m.content.includes("只在右端取等")));
      await selectDefault("work-model", true);
      const second = await run("text-model", "读取同一个文件。");
      assert.equal(second.status, "completed");
      assert.equal(second.routing?.capabilities.includes("tools"), false);
      assert.deepEqual(captured.at(-1)?.body.tools ?? [], []);
    } finally { await app.dispose(); }
  });
});

test("a queued run whose provider becomes unavailable records its attempt and failure", async t => {
  const root = await mkdtemp(join(process.cwd(), "codex/运行残留/unavailable-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await withProtocolFake(() => [], async (endpoint, requests) => {
    const { application: app, runtime } = await createRouteHarness(root, root, 1);
    const profile = "openai-compatible";
    try {
      await app.prepareHostRoute(profile, "cancel", { endpoint }, "fixture-only");
      const first = await app.createProjectSession(root), waiting = await app.createProjectSession(root);
      for (const session of [first, waiting]) assert.ok(await app.setProviderModel(session.id, profile, "cancel"));
      const send = (session: typeof waiting, text: string) => app.send({
        sessionId: session.id, text, selectedModel: "cancel", permissionMode: session.permissionMode, attachments: [],
      });
      await send(first, "占用运行名额");
      assert.deepEqual(await send(waiting, "检查取等条件"), { accepted: true, queued: true });
      await app.setProviderEndpoint(profile, endpoint + "/changed");
      await app.cancel(first.id);
      await runtime.flushPersistence();
      const failed = runtime.listRuns(waiting.id).at(-1)!;
      assert.equal(failed.status, "failed");
      const events = runtime.getSession(waiting.id)!.events.filter(e => e.turnId === failed.runId);
      const types = events.map(e => e.type);
      assert.ok(types.includes("run.started"), JSON.stringify(types));
      assert.ok(types.indexOf("run.started") < types.indexOf("run.failed"));
      const started = events.find(e => e.type === "run.started")!.payload as { inputText: string };
      assert.equal(started.inputText, "检查取等条件");
      const userMessages = runtime.getSession(waiting.id)!.messages.filter(m => m.role === "user");
      assert.deepEqual(userMessages.map(m => m.text), ["检查取等条件"]);
      assert.ok(requests.every(r => !JSON.stringify(r.body.messages).includes("检查取等条件")));
    } finally { await app.dispose(); }
  });
});
