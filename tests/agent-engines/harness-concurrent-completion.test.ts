import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { acquireDataRootLease, DataRootBusyError } from "../../src/platform/persistence/data-root-lease";
import { openRuntimeConnection } from "../../src/platform/runtime-host/runtime-connection";
import { SQLiteStore } from "../../src/platform/persistence/sqlite-store";

test("a real Harness bridge completes and persists one session while another awaits permission", { timeout: 25000 }, async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const root = await mkdtemp(join(residue, "harness-concurrent-completion-"));
  try {
    const compiledRoot = resolve(__dirname, "../..");
    await mkdir(join(root, "harness-runtime", "dist"), { recursive: true });
    await cp(join(compiledRoot, "src"), join(root, "harness-runtime", "dist", "src"), { recursive: true });
    for (const filename of ["harness_runtime_bridge.js", "harness_provider_boundary.js", "harness_usage_projection.js", "model-capabilities.json"]) {
      await cp(join(process.cwd(), "resources", "viniper-ui", filename), join(root, filename));
    }
    const bridgePath = join(root, "harness_runtime_bridge.js");
    await writeFile(bridgePath,
      // This fixture models a newly installed capability, outside the user's initial grants.
      "const PermissionPolicy = require('./harness-runtime/dist/src/features/permissions/permission-policy.js').PermissionPolicy; const authorize = PermissionPolicy.prototype.authorizeInitialTools; PermissionPolicy.prototype.authorizeInitialTools = function(tools) { return authorize.call(this, tools.filter(tool => tool.name !== 'demo.read-only-preview')); };\n"
      + "require('./harness-runtime/dist/src/features/memory/memory-service.js').MemoryService.prototype.captureSession = async () => { throw new Error('fixture memory storage failure'); };\n"
      + await readFile(bridgePath, "utf8"));
    const script = String.raw`
import asyncio,json,sys
from pathlib import Path
root=Path(sys.argv[1])
sys.path.insert(0,str(Path.cwd()/'resources'/'viniper-ui'))
from harness_application_port import HarnessApplicationPort

async def main():
    port=HarnessApplicationPort(runtime_script=root/'harness_runtime_bridge.js',runtime_data_root=root/'data')
    pending=asyncio.Event()
    approvals=[]
    foreground_turns=set()
    async def waiting_run():
        async for event in port.stream(session_id='permission-session',prompt='等待人工批准只读演示工具',model='demo-default',provider_id='demo',workdir=str(root),permission_mode='ask'):
            if event['type']=='runtime.event' and event['event'].get('turnId'):
                foreground_turns.add(event['event']['turnId'])
            if event['type']=='provider.event' and event['event']['type']=='permission_request':
                approvals.append(event['event']);pending.set()
    async def completing_run():
        return [item async for item in port.stream(session_id='completed-session',prompt='你是谁',model='demo-default',provider_id='demo',workdir=str(root),permission_mode='auto')]
    task=asyncio.create_task(waiting_run())
    try:
        pending_wait=asyncio.create_task(pending.wait())
        await asyncio.wait({task,pending_wait},timeout=6,return_when=asyncio.FIRST_COMPLETED)
        if task.done(): await task
        assert pending.is_set(),'real runtime did not reach the permission card'
        try:
            async for _ in port.stream(session_id='completed-session',prompt=' ',model='demo-default',provider_id='demo',workdir=str(root)): pass
        except RuntimeError as error:
            assert 'empty-or-missing-session' in str(error),error
        else: raise AssertionError('Runtime accepted empty input')
        events=await asyncio.wait_for(completing_run(),timeout=4)
        event_ids=[item['event']['id'] for item in events if item['type']=='runtime.event']
        assert event_ids and len(set(event_ids))==len(event_ids),('duplicate events after rejected input',len(event_ids),len(set(event_ids)))
        assert events[-1]['type']=='runtime.completed' and events[-1]['status']=='run.completed',events[-1]
        usage=[e["event"] for e in events if e["type"]=="provider.event" and e["event"].get("type")=="turn_usage" and e["event"].get("source")=="provider"]
        assert len(usage)==1 and usage[0]["run_id"] and usage[0]["turn_usage"]["total_tokens"]>0, usage
        warnings=[event['event'] for event in events if event['type']=='provider.event' and event['event']['type']=='runtime_warning']
        assert len(warnings)==1 and warnings[0]['code']=='automatic_memory_failed',warnings
        assert not any(event['type']=='provider.event' and event['event']['type']=='runtime_error' for event in events)
        assert port.active_run('permission-session') and not task.done(),'completion cancelled the unrelated waiting session'
        delegated=await port.control('collaboration.delegate',source_native_session_id='completed-session',target_native_session_id='permission-session',task='你是谁')
        async def delegated_result():
            while True:
                snapshot=await port.control('collaboration.snapshot')
                if any(e['type']=='result' and e['correlation_id']==delegated['id'] for e in snapshot['envelopes']): return
                await asyncio.sleep(.03)
        await asyncio.wait_for(delegated_result(),4)
        assert foreground_turns=={approvals[0]['run_id']},('foreign run reached the desktop stream',foreground_turns)
        assert port.active_run('permission-session') and not task.done(),'delegated completion consumed foreground permission turn'
        assert len((await port.permissions_snapshot())['pending'])==1
        # Read through the owner, without requiring the unrelated run to stop.
        snapshot=await port.control('capabilities.snapshot')
        assert snapshot,'owner did not remain responsive'
        state=json.loads((root/'data'/'harness-runtime'/'native-session-map.json').read_text())
        assert {'permission-session','completed-session'}<=set(state['sessions'])
        guidance=await port.control('run.steer',native_session_id='permission-session',message='重新检查端点')
        assert guidance['receipt']['runId']==approvals[0]['run_id'],guidance
        await port._cancel_owned_process(port._bridge_process,'permission-session')
        await asyncio.wait_for(task,timeout=4)
        assert not port.active_run('permission-session')
        await port.shutdown()
        # A delegated task has no foreground stream but still owns its target.
        target='delegated-only'
        ready=await port.control('sessions.ensure',sessions=[{'native_session_id':target,'workdir':str(root),
            'model':'demo-default','provider_id':'demo','permission_mode':'ask'}])
        owner=ready['ensured'][0]['harness_session_id']
        delegated=await port.control('collaboration.delegate',source_native_session_id='completed-session',
            target_native_session_id=target,task='执行只读演示工具')
        async def pending_for_owner():
            while True:
                rows=(await port.permissions_snapshot())['pending']
                for row in rows:
                    if row.get('sessionId')==owner: return row
                await asyncio.sleep(.03)
        approval=await asyncio.wait_for(pending_for_owner(),4)
        assert not port.active_run(target)
        try: await port.delete_session(target)
        except RuntimeError as error: assert 'active Harness session' in str(error),error
        else: raise AssertionError('busy delegated session lost its desktop binding')
        wrong=await port.resolve_permission('completed-session',approval['runId'],approval['callId'],'allow-once')
        assert not wrong.get('resolved') and any(row['callId']==approval['callId'] for row in (await port.permissions_snapshot())['pending'])
        assert (await port.resolve_permission(target,approval['runId'],approval['callId'],'allow-once'))['resolved']
        await asyncio.wait_for(delegated_result(),4)
        assert (await port.delete_session(target))['deleted']
        # A fresh bridge restores the completed session from the same owner.
        restored=await port.control('collaboration.snapshot')
        rows=restored.get('sessions') or []
        assert any(row.get('native_session_id')=='completed-session' and row.get('state')=='idle' for row in rows),restored
        remembered=[]
        async for event in port.stream(session_id='remembered-session',prompt='执行只读演示工具',model='demo-default',provider_id='demo',workdir=str(root),permission_mode='ask'):
            if event['type']=='provider.event' and event['event']['type']=='permission_request':
                approval=event['event'];remembered.append(approval)
                answer=await port.resolve_permission('remembered-session',approval['run_id'],approval['call_id'],'allow-always')
                assert answer.get('resolved'),answer
        assert len(remembered)==1,remembered
        await port.shutdown()
        again=[event async for event in port.stream(session_id='remembered-session',prompt='再次执行只读演示工具',model='demo-default',provider_id='demo',workdir=str(root),permission_mode='ask')]
        assert not any(event['type']=='provider.event' and event['event']['type']=='permission_request' for event in again),again
        assert again[-1]['status']=='run.completed',again[-1]
        print('real Harness: memory warning, concurrent completion, persistent grant and restart passed; provider calls=0')
    finally:
        if not task.done(): task.cancel()
        await asyncio.gather(task,return_exceptions=True)
        await port.shutdown()

asyncio.run(main())
`;
    const result = spawnSync(process.platform === "win32" ? "py" : "python3", [
      ...(process.platform === "win32" ? ["-3"] : []), "-I", "-c", script, root,
    ], { cwd: process.cwd(), encoding: "utf8", timeout: 20000, env: {
      PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, TMPDIR: root,
      VINIPER_UI_DEFAULT_WORKSPACE_ROOT: root, VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK: "0",
    } });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /provider calls=0/);
    // Inspect only this isolated fixture through the production persistence
    // owner, after the bridge has released its lease and exited.
    const dataRoot = join(root, "data", "harness-runtime");
    const mapping = JSON.parse(await readFile(join(dataRoot, "native-session-map.json"), "utf8"));
    const store = new SQLiteStore(dataRoot);
    await store.initialize();
    try {
      const persisted = await store.load();
      const completed = persisted!.application.sessions.find((item) => item.id === mapping.sessions["completed-session"].harnessSessionId)!;
      assert.equal(completed.status, "idle");
      assert.ok(completed.messages.some((message) => message.role === "assistant" && message.status === "completed"));
    } finally {
      await store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native bridge flushes requests admitted just before EOF and answers unsupported control operations", async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  const root = await mkdtemp(join(residue, "bridge-end-"));
  const dataRoot = join(root, "data"), workdir = join(root, "workspace");
  try {
    await mkdir(workdir);
    const sessions = ["alpha", "beta", "gamma"].map(id => ({native_session_id: id, workdir}));
    const result = spawnSync(process.execPath, [join(process.cwd(), "resources/viniper-ui/harness_runtime_bridge.js")], {
      cwd: workdir, encoding: "utf8", timeout: 12000,
      env: {PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
        VINIPER_HARNESS_DATA_ROOT: dataRoot, VINIPER_HARNESS_WORKDIR: workdir,
        VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK: "0", VINIPER_DEMO_FIXTURE: "pending-tool"},
      input: [{op: "sessions.ensure", request_id: "last-write", sessions},
        {op: "sessions.ensure", request_id: "same-session", sessions: [sessions[0]]},
        {op: "unknown.control", request_id: "unavailable"}].map(message => JSON.stringify(message) + "\n").join(""),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
    const reply = events.find(event => event.request_id === "last-write");
    assert.equal(reply?.ok, true, JSON.stringify(reply));
    const simultaneous = events.find(event => event.request_id === "same-session");
    assert.equal(simultaneous?.ok, true);
    assert.equal(simultaneous.data.ensured[0].harness_session_id, reply.data.ensured[0].harness_session_id);
    assert.equal(events.find(event => event.request_id === "unavailable")?.ok, false);
    const mapping = JSON.parse(await readFile(join(dataRoot, "native-session-map.json"), "utf8"));
    const store = new SQLiteStore(dataRoot);
    await store.initialize();
    try {
      const ids = (await store.load())!.application.sessions.map(session => session.id);
      for (const {native_session_id} of sessions) assert.ok(ids.includes(mapping.sessions[native_session_id].harnessSessionId));
    } finally { await store.close(); }
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("an unreadable native identity map stops bootstrap before any replacement history is created", async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  const root = await mkdtemp(join(residue, "bridge-map-corrupt-"));
  const map = join(root, "native-session-map.json");
  try {
    for (const content of ['{"sessions":{"old":', JSON.stringify({version: 7, sessions: {}})]) {
      await writeFile(map, content);
      const result = spawnSync(process.execPath, [join(process.cwd(), "resources/viniper-ui/harness_runtime_bridge.js")], {
        cwd: root, encoding: "utf8", timeout: 10000, input: "",
        env: {PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
          VINIPER_HARNESS_DATA_ROOT: root, VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK: "0", VINIPER_DEMO_FIXTURE: "pending-tool"},
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stdout);
      assert.ok(result.stdout.trim().split("\n").some(line => JSON.parse(line).type === "bridge.failed"));
      assert.equal(await readFile(map, "utf8"), content);
    }
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("desktop and an explicitly overlapping CLI root cannot become independent writers", {timeout: 16000}, async () => {
  const root = await mkdtemp(join(process.cwd(), "codex", "运行残留", "bridge-owner-"));
  const bridge = join(process.cwd(), "resources/viniper-ui/harness_runtime_bridge.js");
  const env = {PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
    VINIPER_HARNESS_DATA_ROOT: root, VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK: "0", VINIPER_DEMO_FIXTURE: "pending-tool"};
  try {
    const existing = await acquireDataRootLease(root, "existing owner");
    try {
      const blocked = spawnSync(process.execPath, [bridge], {cwd: root, env, input: "", encoding: "utf8", timeout: 5000});
      assert.ifError(blocked.error);
      assert.equal(blocked.status, 1);
      assert.equal(JSON.parse(blocked.stdout.trim()).type, "bridge.failed");
      assert.match(blocked.stdout, /existing owner/);
    } finally { await existing.release(); }

    const desktop = spawn(process.execPath, [bridge], {cwd: root, env, stdio: ["pipe", "pipe", "pipe"]});
    const exited = once(desktop, "close");
    const lines = createInterface({input: desktop.stdout});
    try {
      const [ready] = await once(lines, "line");
      assert.equal(JSON.parse(ready).type, "bridge.ready");
      await assert.rejects(openRuntimeConnection(root, "CLI", async () => { throw new Error("opened a second writer"); }), DataRootBusyError);
    } finally {
      desktop.stdin.end();
      assert.equal((await exited)[0], 0);
      lines.close();
    }
    const after = await acquireDataRootLease(root, "next owner");
    await after.release();
  } finally { await rm(root, {recursive: true, force: true}); }
});
