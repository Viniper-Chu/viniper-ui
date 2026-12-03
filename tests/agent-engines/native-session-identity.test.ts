import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { PRODUCT_VERSION } from "../../src/core/contracts";
import { createSessionSnapshot } from "../../src/features/sessions/session-factory";
import { SQLiteStore } from "../../src/platform/persistence/sqlite-store";

test("cold desktop retries preserve exactly one owner through binding and catalogue failures", async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, {recursive:true});
  const root = await mkdtemp(join(residue, "native-session-identity-"));
  const script = String.raw`
import asyncio,json,sqlite3,sys
from pathlib import Path
root=Path(sys.argv[1])
sys.path.insert(0,str(Path.cwd()/"resources/viniper-ui"))
from harness_application_port import HarnessApplicationPort

async def main():
    port=HarnessApplicationPort(runtime_data_root=root/"data")
    dbfile=port.runtime_data_root/"harness.sqlite"
    binding=port.runtime_data_root/"native-session-map.json"
    async def ensure(native, **options):
        row=dict(native_session_id=native,workdir=str(root),model="demo-default",provider_id="demo",permission_mode="ask")
        row.update(options)
        reply=await port.control("sessions.ensure",sessions=[row])
        return reply["ensured"][0]["harness_session_id"]
    def owners():
        with sqlite3.connect(dbfile) as db: return {r[0] for r in db.execute("SELECT session_id FROM sessions")}
    try:
        await port.control("harness.snapshot")
        initial=owners()
        assert initial
        headers=await port.control("sessions.snapshot", metadata_only=True)
        assert {row["id"] for row in headers["sessions"]}==initial
        assert all("messages" not in row for row in headers["sessions"]), "catalogue read included transcripts"
        requested=next(iter(initial))
        specific=await port.control("sessions.snapshot", session_ids=[requested])
        assert [row["id"] for row in specific["sessions"]]==[requested] and "messages" in specific["sessions"][0]
        assert (await port.control("sessions.snapshot",session_ids=[]))["sessions"]==[]
        # The Runtime has booted. Force the actual atomic map rename to fail.
        binding.mkdir()
        try: await ensure("assignment-a")
        except RuntimeError: pass
        else: raise AssertionError("unexpected success with an unwritable binding")
        binding.rmdir()
        await port.shutdown()
        first=await ensure("assignment-a")
        assert owners()==initial|{first}, "cold retry created a second Harness session"
        with sqlite3.connect(dbfile) as db:
            db.execute("CREATE TRIGGER refuse_create BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT,'fixture create refused'); END")
        try: await ensure("assignment-b")
        except RuntimeError: pass
        else: raise AssertionError("catalogue write should fail")
        reserved=json.loads(binding.read_text())["sessions"]["assignment-b"]["harnessSessionId"]
        assert reserved not in owners()
        await port.shutdown()
        with sqlite3.connect(dbfile) as db: db.execute("DROP TRIGGER refuse_create")
        second=await ensure("assignment-b")
        assert second==reserved and owners()==initial|{first,second}
        try: await ensure("assignment-c",reasoning="invalid-effort")
        except RuntimeError: pass
        else: raise AssertionError("the setting must fail after the catalogue commit")
        third=json.loads(binding.read_text())["sessions"]["assignment-c"]["harnessSessionId"]
        assert third in owners()
        after_failure=await port.control("collaboration.snapshot")
        assert all(row["native_session_id"]!="assignment-c" for row in after_failure["sessions"])
        await port.shutdown()
        assert await ensure("assignment-c",reasoning="high")==third
        with sqlite3.connect(dbfile) as db:
            payload,=db.execute("SELECT payload_json FROM sessions WHERE session_id=?",(third,)).fetchone()
            assert json.loads(payload)["reasoning"]=="high"
        assert owners()==initial|{first,second,third}
        assert (await port.control("sessions.snapshot",session_ids=[first,second,third]))["sessions"]==[]
        receipt=await port.prepare_session_deletion("assignment-a","fixture-owner")
        assert receipt=={"ticket":"fixture-owner","owner":first}
        await port.abort_session_deletion("assignment-a","different-ticket")
        try: await ensure("assignment-a")
        except RuntimeError: pass
        else: raise AssertionError("a competing submission entered a reserved removal")
        assert first in owners()
        await port.abort_session_deletion("assignment-a","fixture-owner")
        assert await ensure("assignment-a")==first
        assert "pending" not in json.loads(binding.read_text())["sessions"]["assignment-b"]
        await port.shutdown()
        legacy=json.loads(binding.read_text())
        legacy["sessions"]["assignment-b"]["future_metadata"]={"value":23}
        binding.write_text(json.dumps(legacy))
        events=[event async for event in port.stream(session_id="assignment-b",workdir=str(root),model="demo-default",provider_id="demo",permission_mode="auto",prompt="你是谁")]
        assert events[-1]["status"]=="run.completed"
        assert json.loads(binding.read_text())["sessions"]["assignment-b"].get("future_metadata")=={"value":23}
        await port.shutdown()
        assert await ensure("assignment-b")==second
        with sqlite3.connect(dbfile) as db:
            assert db.execute("SELECT COUNT(*) FROM messages WHERE session_id=? AND role='assistant'",(second,)).fetchone()[0]==1
    finally: await port.shutdown()

asyncio.run(asyncio.wait_for(main(),20))
`;
  try {
    const result = spawnSync("python3", ["-I","-B","-c",script,root], {
      encoding:"utf8", timeout:25000,
      env:{PATH:process.env.PATH, HOME:root, USERPROFILE:root, SystemRoot:process.env.SystemRoot,
        VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK:"0", VINIPER_LOCAL_AGENT_PROFILE:join(root,"absent.json")},
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("the real desktop port reads a long retired transcript while an unrelated control completes", async () => {
  const root = await mkdtemp(join(process.cwd(),"codex","运行残留","large-native-history-"));
  try {
    const store = new SQLiteStore(join(root,"data","harness-runtime"));
    await store.initialize();
    const session = createSessionSnapshot("D:\\Agent",1700000000000);
    try {
      const text = "数学📐：先检验定义域与端点。".repeat(2500);
      for (let i=0;i<128;i++) session.messages.push({id:"m"+i,role:"assistant",text:text+i,createdAt:session.createdAt,status:"completed"});
      assert.ok(Buffer.byteLength(text)*session.messages.length > 8*1024*1024);
      await store.saveSnapshot({schemaVersion:3,productVersion:PRODUCT_VERSION,activeSessionId:session.id,sessions:[session]});
    } finally { await store.close(); }
    const code = String.raw`
import asyncio,os,sys
from pathlib import Path
sys.path.insert(0,str(Path.cwd()/'resources/viniper-ui'))
from harness_application_port import HarnessApplicationPort
async def check():
    port=HarnessApplicationPort(runtime_data_root=Path(sys.argv[1])/'data')
    try:
        await port.control("permissions.snapshot")
        owner=port._bridge_process
        history, permissions=await asyncio.gather(port.session_snapshot(session_ids=[sys.argv[2]]),port.permissions_snapshot())
        assert permissions=={"pending":[]}
        rows=history["sessions"][0]["messages"]
        assert len(rows)==128
        unit="数学📐：先检验定义域与端点。"*2500
        assert all(row["content"]==unit+str(i) for i,row in enumerate(rows))
        assert port._bridge_process is owner and (await port.permissions_snapshot())==permissions
        del rows,history
        from unittest.mock import patch
        desktop=Path(sys.argv[1])/"desktop"
        os.environ.update(VINIPER_UI_DATA_DIR=str(desktop),VINIPER_UI_DEMO_ONLY="1",
                          VINIPER_UI_DEFAULT_WORKSPACE_ROOT=sys.argv[1],CLAUDE_CONFIG_DIR=str(desktop/"empty"))
        import server
        with patch.object(server.VINIPER_TRANSPORT,"application_port",port):
            assert (await server.project_harness_sessions())["message_count"]==128
            assert not (await server.project_harness_sessions())["changed"]
            saved=server.session_store.load()["legacy-harness-"+sys.argv[2]]
            assert len(saved["messages"])==128 and saved["messages"][-1]["content"]==unit+"127"
    finally: await port.shutdown()
asyncio.run(asyncio.wait_for(check(),20))
`;
    const result=spawnSync("python3",["-I","-B","-c",code,root,session.id],{
      encoding:"utf8",timeout:25000,
      env:{PATH:process.env.PATH,HOME:root,USERPROFILE:root,SystemRoot:process.env.SystemRoot,
        VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK:"0",VINIPER_LOCAL_AGENT_PROFILE:join(root,"absent.json")},
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
  } finally { await rm(root,{recursive:true,force:true}); }
});


test("a stale native binding cannot expose, reconfigure or delete another engine's history", async () => {
  const root = await mkdtemp(join(process.cwd(),"codex","运行残留","native-foreign-owner-"));
  const store = new SQLiteStore(root);
  const original = createSessionSnapshot(root,1,"claude-code-default","auto",undefined,"claude-code");
  const native = createSessionSnapshot(root,2);
  try {
    await store.initialize();
    await store.saveSnapshot({schemaVersion:3,productVersion:PRODUCT_VERSION,activeSessionId:native.id,sessions:[original,native]});
    await store.close();
    const map = join(root,"native-session-map.json");
    const content = JSON.stringify({version:1,sessions:{old:{harnessSessionId:original.id},healthy:{harnessSessionId:native.id}}});
    await writeFile(map,content);
    const commands = [
      {op:"collaboration.snapshot",request_id:"list"},
      {op:"sessions.ensure",request_id:"ensure",sessions:[{native_session_id:"old",workdir:root}]},
      {op:"sessions.delete",request_id:"delete",native_session_id:"old"},
    ];
    const child = spawnSync(process.execPath,[join(process.cwd(),"resources/viniper-ui/harness_runtime_bridge.js")],{
      cwd:root,input:commands.map(c=>JSON.stringify(c)).join("\n")+"\n",encoding:"utf8",timeout:12000,
      env:{PATH:process.env.PATH,HOME:root,USERPROFILE:root,SystemRoot:process.env.SystemRoot,
        VINIPER_HARNESS_DATA_ROOT:root,VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK:"0",VINIPER_DEMO_FIXTURE:"pending-tool"},
    });
    assert.ifError(child.error);assert.equal(child.status,0,child.stderr);
    const events=child.stdout.trim().split("\n").map(line=>JSON.parse(line));
    const reply=(id:string)=>events.find(e=>e.request_id===id);
    assert.deepEqual(reply("list").data.sessions.map((s:{native_session_id:string})=>s.native_session_id),["healthy"]);
    assert.equal(reply("ensure").ok,false);
    assert.equal(reply("delete").ok,false);
    assert.equal(await readFile(map,"utf8"),content);
    await store.initialize();
    assert.deepEqual((await store.load())!.application.sessions.map(s=>[s.id,s.engineId]),[[original.id,"claude-code"],[native.id,"viniper"]]);
  } finally {await store.close();await rm(root,{recursive:true,force:true});}
});
