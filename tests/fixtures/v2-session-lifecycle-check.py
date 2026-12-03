"""A deleted session must not be recreated by a still-open page's polling."""
import asyncio,json,os,sys
from unittest.mock import patch
from pathlib import Path
root=Path(sys.argv[1]).resolve()
assert root.is_relative_to(Path.cwd()/'codex/运行残留')
for key in list(os.environ):
    if key.startswith(('VINIPER_','ANTHROPIC_','CLAUDE_','OPENAI_')):os.environ.pop(key)
os.environ.update(VINIPER_UI_DATA_DIR=str(root/'data'),CLAUDE_CONFIG_DIR=str(root/'claude'),VINIPER_UI_DEFAULT_WORKSPACE_ROOT=str(root),VINIPER_UI_PORT='17959',VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK='0')
sys.path.insert(0,str(Path.cwd()/'resources/viniper-ui'))
import httpx,server
from attachment_store import attachment_message_items
class Port:
    async def prepare_session_deletion(self,sid,ticket): return {'ticket':ticket,'owner':sid}
    async def abort_session_deletion(self,sid,ticket): pass
    async def delete_session(self,sid,receipt=None):return {'deleted':True}
    async def control(self,op,**kwargs):
        if op=='goals.load':return {'goals':getattr(self, 'goals', None)}
        if op=='goals.save':self.goals=kwargs['goals'];return {'saved':True}
        if op=='scheduler.prepare':
            if kwargs.get('cron')=='bad':raise RuntimeError('invalid cron')
            return {'id':'fixture-cron','schedule':None}
        if op=='scheduler.create':
            return {'schedule':{'id':'fixture-cron','native_session_id':kwargs['native_session_id']}}
        return {'ok':True}
server.VINIPER_TRANSPORT.application_port=Port()
server.provider_config=lambda *_args,**_kwargs:{'model':'fixture','provider':'fixture','base_url':'http://127.0.0.1:1','api_key':''}
requests=[]
async def fixture_stream(sid,prompt,**kwargs):
    requests.append((sid,kwargs))
    yield {'type':'text','content':'fixture accepted'}
    yield {'type':'done'}
production_stream=server.stream_viniper_with_queue
server.stream_viniper_with_queue=fixture_stream
server.get_skills=lambda *_args,**_kwargs:[]
server.allowed_model=lambda *_args,**_kwargs:'fixture'
async def check_attachments(client, sid):
    import base64
    from attachment_store import AttachmentStore, AttachmentTooLarge, InvalidAttachment
    payload = b"math" * 160001
    encoded = "data:text/plain;base64," + base64.b64encode(payload).decode()
    bounded = AttachmentStore(root / "bounded-attachments", len(payload), len(payload))
    original_decode = base64.b64decode
    blocks = []
    def read_block(block, **kwargs):
        blocks.append(len(block))
        return original_decode(block, **kwargs)
    with patch("attachment_store.base64.b64decode", new=read_block):
        record, = bounded.save(sid, [{"name": "full.txt", "data": encoded}])
        assert len(blocks) > 1 and Path(record["path"]).read_bytes() == payload
        blocks.clear()
        bounded.per_file_limit = 1024
        try:
            bounded.save(sid, [{"name": "too-large", "data": encoded}])
        except AttachmentTooLarge:
            assert not blocks
        else:
            raise AssertionError("expected pre-decode file limit")
        bounded.per_file_limit = len(payload)
        try:
            bounded.save(sid, [{"name": "mid-padding", "data": "YQ==" + "YWFh" * 70000}])
        except InvalidAttachment:
            pass
        else:
            raise AssertionError("non-terminal padding accepted")
        assert list(bounded.directory(sid).iterdir()) == [Path(record["path"])]
    assert server.safe_attachment_filename("题图.png") == "题图.png"
    assert server.safe_attachment_filename("../几何题/图像.jpg") == "图像.jpg"
    long_name = server.safe_attachment_filename("长" * 180 + ".webp")
    assert long_name.endswith(".webp") and len(long_name.encode("utf-8")) <= 120
    image = {"name": "图" * 90 + ".png", "data": "YWJj", "type": "image/png"}
    response = await client.post("/api/goals", json={"session_id": sid, "prompt": "读附件", "attachments": [image]})
    assert response.status_code == 200, response.text
    goal = response.json()["goal"]
    entry = goal["attachments"][0]
    directory = Path(entry["path"]).parent
    stored = attachment_message_items([entry], sid)[0]
    opened = await client.get(stored["url"])
    # Old messages used a second 120-byte shortening after the unique prefix was added.
    legacy_url = "/api/attachments/" + sid + "/" + server.safe_attachment_filename(entry["filename"])
    old = await client.get(legacy_url)
    accepted_files = set(directory.iterdir())
    duplicate = await client.post("/api/goals", json={"session_id": sid, "prompt": "第二个目标", "attachments": [image]})
    assert duplicate.status_code == 400 and set(directory.iterdir()) == accepted_files
    await client.delete("/api/goals/" + goal["id"])
    before = set(directory.iterdir())
    rejected = await client.post("/api/goals", json={"session_id": sid, "prompt": "无效附件",
        "attachments": [image, {"name": "bad.txt", "data": "invalid!"}]})
    original_limit = server.attachment_store.per_file_limit
    try:
        server.attachment_store.per_file_limit = 2
        oversized = await client.post("/api/goals", json={"session_id": sid, "prompt": "超限附件", "attachments": [image]})
        assert oversized.status_code == 413 and set(directory.iterdir()) == before
    finally:
        server.attachment_store.per_file_limit = original_limit
    assert (opened.status_code, old.status_code, opened.content == old.content == b"abc",
            rejected.status_code, set(directory.iterdir()) == before) == (200, 200, True, 400, True)

async def check_early_cancel():
    from agent_run_coordinator import AgentRunCoordinator
    coord = AgentRunCoordinator()
    entered = []
    async def producer():
        entered.append(True)
        yield {"type": "done"}

    first = coord.start("one", producer)
    assert await coord.cancel("one")
    assert first.terminal and not coord.has_active("one"), "pre-start cancellation kept the session occupied"
    assert [e["status"] for e in first.events if e["type"] == "done"] == ["cancelled"]
    assert not entered
    next_run = coord.start("one", producer)
    await next_run.task
    assert next_run.status == "completed" and entered == [True]
    last = coord.start("other", producer)
    await coord.shutdown()
    assert last.terminal and last.status == "cancelled" and entered == [True]
    running, closing, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    cleaned = []
    async def slow_to_close():
        try:
            running.set()
            await asyncio.Event().wait()
            yield {"type": "done"}
        finally:
            closing.set()
            await release.wait()
            cleaned.append(True)
    record = coord.start("cleanup", slow_to_close)
    await running.wait()
    stop = asyncio.create_task(coord.cancel("cleanup"))
    await closing.wait()
    second = asyncio.create_task(coord.cancel("cleanup"))
    await asyncio.sleep(0)
    assert not record.terminal
    release.set()
    await asyncio.gather(stop, second)
    assert cleaned == [True] and record.terminal and record.status == "cancelled"


async def check_unanswered_direct_turn(root):
    sid = "accepted-without-output"
    server.create_session_record(sid, workdir=str(root))
    class Request:
        async def json(self):
            return {"message": "已受理的消息", "attachments": [{"name":"资料","data":"YWJj"}]}
    await server.submit_run(sid, Request())
    assert (await server.cancel_run(sid))["cancelled"]
    saved = server.session_store.load()[sid]
    assert saved["last_run_status"] == "cancelled", "the accepted cancellation was absent from durable history"
    assert [m["role"] for m in saved["messages"]] == ["user", "assistant"]
    assert saved["messages"][-1].get("cancelled") and not saved["messages"][-1].get("pending")
    assert not server.agent_run_coordinator().has_active(sid)
    await server.delete_session(sid)


async def check_rejected_run(client, sid):
    before = dict(server.sessions[sid])
    failed = await client.post("/api/runs/"+sid, json={"mode":"viniper", "message":"被拒绝", "task_mode":"plan",
        "attachments":[{"name":"broken","data":"invalid!"}]})
    assert failed.status_code == 400, failed.text
    keys = ("model", "task_mode", "reasoning", "selected_skills")
    assert {k: before.get(k) for k in keys} == {k: server.sessions[sid].get(k) for k in keys}
    with patch.object(server, "stream_viniper_with_queue", side_effect=RuntimeError("fixture stream start rejected")):
        try:
            await client.post("/api/runs/"+sid, json={"mode":"viniper","message":"启动失败","task_mode":"plan"})
        except RuntimeError as exc:
            assert "fixture stream start rejected" in str(exc)
        else:
            raise AssertionError("expected producer refusal")
    assert not server.agent_run_coordinator().has_active(sid)
    assert {k: before.get(k) for k in keys} == {k: server.sessions[sid].get(k) for k in keys}
    save = server.session_store.commit_record
    writes = []
    def lose_first_receipt(*args, **kwargs):
        save(*args, **kwargs)
        writes.append(True)
        if len(writes) == 1:
            raise OSError("fixture settings receipt lost")
    with patch.object(server.session_store, "commit_record", side_effect=lose_first_receipt):
        try:
            await client.post("/api/runs/"+sid, json={"mode":"viniper","message":"保存失败","task_mode":"plan"})
        except OSError as exc:
            assert "fixture settings receipt lost" in str(exc)
        else:
            raise AssertionError("expected options save failure")
    assert len(writes) == 2 and not server.agent_run_coordinator().has_active(sid)
    saved = server.session_store.load()[sid]
    assert {k: before.get(k) for k in keys} == {k: saved.get(k) for k in keys}
    assert saved["messages"] == before["messages"]


async def check_rejected_queue_upload(client, sid):
    folder = server.attachment_store.directory(sid)
    before = set(folder.iterdir()) if folder.exists() else set()
    with patch("agent_queue.write_json", side_effect=OSError("fixture queue failure")):
        failed = await client.post("/api/runs/"+sid+"/queue",json={"message":"被拒绝",
            "attachments":[{"name":"临时资料.txt","data":"YWJj"}]})
    assert failed.status_code == 503, failed.text
    assert set(folder.iterdir()) == before
    assert server.agent_queue_store().list(sid) == []

async def check_event_boundary(client, sid):
    async def native_events(session_id, *args, **kwargs):
        yield {"type": "assistant_start"}
        yield {"type": "text", "content": "第一行\n第二行"}
        server.sessions[session_id]["last_run_status"] = "completed"
        yield {"type": "done"}
    with patch.object(server, "stream_viniper_with_queue", production_stream), \
         patch.object(server.VINIPER_TRANSPORT, "stream", native_events), \
         patch.object(server, "sse", wraps=server.sse) as serialize:
        response = await client.post("/api/runs/"+sid, json={"mode":"viniper", "message":"事件边界"})
    frames = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert [e["type"] for e in frames] == ["assistant_start", "text", "done"], frames
    assert frames[1]["content"] == "第一行\n第二行"
    assert serialize.call_count == len(frames), (serialize.call_count, len(frames))

async def check_delete_admission(client, root):
    sid = "delete-admission"
    server.create_session_record(sid, name="删除竞争", workdir=str(root))
    entered, release = asyncio.Event(), asyncio.Event()
    async def refuse(_sid, _ticket):
        entered.set()
        await release.wait()
        raise RuntimeError("fixture deletion refused")
    with patch.object(server.VINIPER_TRANSPORT.application_port, "prepare_session_deletion", side_effect=refuse):
        deleting = asyncio.create_task(client.delete("/api/sessions/"+sid))
        await asyncio.wait_for(entered.wait(), 2)
        try:
            duplicate = await client.delete("/api/sessions/"+sid)
            competing = await client.post("/api/runs/"+sid,json={"mode":"viniper","message":"重叠启动"})
        finally:
            release.set()
            rejected = await deleting
    assert [r.status_code for r in (duplicate, competing, rejected)] == [409, 409, 409]
    next_run = await client.post("/api/runs/"+sid,json={"mode":"viniper","message":"恢复"})
    assert next_run.status_code == 200 and "fixture accepted" in next_run.text
    assert (await client.delete("/api/sessions/"+sid)).status_code == 200
    assert server.agent_run_coordinator().snapshot(sid) is None

async def check_catalogue_publication(client, root):
    sid = "catalogue-edit"
    live = server.create_session_record(sid, name="保留名", workdir=str(root))
    live["messages"].append({"role":"user","content":"之前已接纳的正文"})
    server.save_sessions_to_disk(immediate=False)
    with patch("session_snapshot_store.atomic_text_writer", side_effect=OSError("fixture catalogue failure")):
        for verb, path, body in (("PUT", "/api/sessions/"+sid, {"pinned":True,"name":"未保存名"}),
                                  ("POST", "/api/workspaces/remove", {"session_id":sid,"confirm":True})):
            try:
                await client.request(verb, path, json=body)
            except OSError:
                pass
            else:
                raise AssertionError("expected catalogue failure")
        try:
            server.create_session_record("not-saved", workdir=str(root))
        except OSError:
            pass
        else:
            raise AssertionError("expected creation failure")
    server.session_store.flush()
    assert server.sessions[sid] is live and "not-saved" not in server.sessions
    saved = server.session_store.load()[sid]
    assert saved["name"] == live["name"] == "保留名" and not live["pinned"]
    assert saved["workdir"] == str(root) and saved["messages"][-1]["content"] == "之前已接纳的正文"
    assert (await client.put("/api/sessions/"+sid,json={"name":"已发布名"})).status_code == 200
    assert server.sessions[sid] is live and live["name"] == "已发布名"
    assert (await client.delete("/api/sessions/"+sid)).status_code == 200

async def check_delete_snapshot_failure(client, root):
    sid = "delete-snapshot"
    server.create_session_record(sid, name="保留源资料", workdir=str(root))
    attachment, = server.attachment_store.save(sid, [{"name":"源资料.txt", "data":"YWJj"}])
    source = Path(attachment["path"])
    with patch("session_snapshot_store.atomic_text_writer", side_effect=OSError("fixture snapshot failure")):
        try:
            await client.delete("/api/sessions/"+sid)
        except OSError:
            pass
        else:
            raise AssertionError("expected refused native snapshot")
    server.session_store.flush()
    await server.recover_session_removals()
    assert sid in server.sessions and sid in server.session_store.load()
    assert source.read_bytes() == b"abc"
    assert (await client.delete("/api/sessions/"+sid)).status_code == 200
    assert sid not in server.session_store.load() and not source.exists()

async def check_removal_cleanup_recovery(client, root):
    sid = "explicitly-removed"
    server.create_session_record(sid, name="定向清理", workdir=str(root))
    queue = server.agent_queue_store()
    a = queue.enqueue(sid, "移除的会话")
    ledger = server.context_usage_ledger()
    ledger.record_estimate(sid, 11, model="fixture", context_limit=100)
    b = queue.enqueue("other-queue", "保留待办")
    asset, = server.attachment_store.save(sid, [{"name":"本轮资料.txt","data":"YWJj"}])
    with patch("agent_queue.write_json", side_effect=OSError("fixture cleanup unavailable")):
        result = await client.delete("/api/sessions/"+sid)
    assert result.status_code == 202 and result.json() == {"ok":True, "deleted":True, "cleanup_pending":True}, result.text
    assert sid not in server.session_store.load() and queue.list(sid) == [a]
    assert Path(asset["path"]).is_file()
    from session_snapshot_store import SessionSnapshotStore
    fresh = SessionSnapshotStore(server.SESSIONS_FILE, server.normalize_session)
    assert sid not in fresh.load()
    with patch.object(server,"session_store",fresh):
        for writer in ("usage_records.write_json", "attachment_store.shutil.rmtree"):
            with patch(writer, side_effect=OSError("fixture cleanup retry")):
                try:
                    await server.recover_session_removals()
                except OSError:
                    pass
                else:
                    raise AssertionError(writer)
            assert fresh.removals.exists() and Path(asset["path"]).exists()
        await server.recover_session_removals()
        await server.recover_session_removals()
    assert queue.list(sid) == [] and queue.list("other-queue") == [b]
    assert not Path(asset["path"]).exists() and not fresh.removals.exists()

async def check_removed_workspace_binding(client):
    sid = "cleared-workdir"
    live = server.create_session_record(sid, workdir=str(root))
    response = await client.post("/api/workspaces/remove", json={"session_id": sid, "confirm": True})
    assert response.json()["binding_cleared"] and root.is_dir()
    assert live["workdir"] == ""
    detail = await client.get("/api/sessions/" + sid)
    assert detail.json()["workdir"] == "", "reading the session recreated its removed workspace binding"
    assert server.session_store.load()[sid]["workdir"] == ""
    with patch.object(server, "normalize_session", wraps=server.normalize_session) as decode:
        assert server.safe_session(sid) is live and server.safe_session(sid) is live
        assert decode.call_count == 0, "an ordinary lookup must not remigrate a live session"
    old = server.normalize_session("old", {"id": "old", "mode": "viniper"})
    assert old["workdir"] == str(root), "old rows with no workdir still receive the default"
    assert (await client.delete("/api/sessions/" + sid)).status_code == 200


async def check_archived_cli_session(client):
    sid = "archived-cli"
    message = {"role": "assistant", "content": "原 CLI 记录"}
    handoff = {"checkpoint": 7}
    row = {"id": sid, "mode": "claude", "name": "保留的旧会话", "messages": [message], "native_terminal_sync": handoff}
    server.session_store.commit_record(server.sessions, sid, row)
    original = server.SESSIONS_FILE.read_bytes()
    listed = (await client.get("/api/sessions")).json()["sessions"]
    assert all(item["id"] != sid for item in listed)
    assert (await client.post("/api/runs/" + sid, json={"message": "不能从桌面启动"})).status_code == 400
    assert (await client.delete("/api/sessions/" + sid)).status_code == 400
    assert server.SESSIONS_FILE.read_bytes() == original
    restored = server.session_store.load()[sid]
    assert restored["mode"] == "claude" and restored["messages"][0]["content"] == message["content"]
    assert restored["native_terminal_sync"] == handoff
    assert restored["claude_session_id"] == "", "opening an archived session invented a CLI resume ID"
    assert server.normalize_session("opaque", dict(row, claude_session_id="original-cli-id"))["claude_session_id"] == "original-cli-id"
    with patch.object(server, "load_app_settings", wraps=server.load_app_settings) as preferences:
        server.normalize_session(sid, dict(row, permission_mode="plan", workdir=str(root)))
        assert preferences.call_count == 0, "a stored engine permission needs no default settings"
    with patch.object(server, "load_app_settings", return_value={"runtime":{"permission_mode_by_mode":{"viniper":"review"}}}):
        legacy = server.normalize_session("old", {"mode":"chat", "workdir": str(root)})
        assert legacy["mode"] == "viniper" and legacy["permission_mode"] == "review"



async def main():
    await check_early_cancel()
    await check_unanswered_direct_turn(root)
    # The installed picker gets the same model-specific levels as the wire adapters.
    for service,model,expected in (
        ('openai','gpt-6.2-sol',['low','medium','high','xhigh','max']),
        ('anthropic','claude-opus-4-6',['low','medium','high','max']),
        ('deepseek','deepseek-v4-pro',['none','low','high','max']),
        ('openai','unlisted-model',[]),
    ):
        cfg={'base_url':server.MODEL_SERVICES[service]['endpoint']}
        selected=service+'::'+model
        assert server.model_capabilities_for_connection(cfg,selected)['reasoning_options']==expected
    cfg={'base_url':server.DEEPSEEK_CHAT_ENDPOINT}
    assert server.run_reasoning(cfg,'deepseek-flash',None,'off')=='none'
    assert server.run_reasoning(cfg,'deepseek-flash','off',None)=='none'
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app),base_url='http://127.0.0.1:17959') as client:
        created=await client.post('/api/sessions',json={'mode':'viniper','workdir':str(root),'permission_mode':'ask'})
        assert created.status_code==200,created.text
        sid=created.json()['session_id']
        await check_attachments(client, sid)
        await check_rejected_run(client, sid)
        await check_event_boundary(client, sid)
        await check_delete_admission(client, root)
        await check_delete_snapshot_failure(client, root)
        await check_removal_cleanup_recovery(client, root)
        await check_catalogue_publication(client, root)
        other=await client.post('/api/sessions',json={'mode':'viniper','name':'keep me','workdir':str(root)})
        other_id=other.json()['session_id']
        changed=await client.put('/api/sessions/'+sid,json={'name':'renamed','pinned':True})
        assert changed.status_code==200,changed.text
        listed=(await client.get('/api/sessions')).json()['sessions']
        assert listed[0]['id']==sid and listed[0]['name']=='renamed' and listed[0]['pinned']
        saved=server.session_store.load()
        assert saved[sid]['name']=='renamed' and saved[sid]['pinned']
        assert saved[other_id]['name']=='keep me' and not saved[other_id]['pinned']
        assert (await client.put('/api/sessions/'+sid,json={'pinned':False})).status_code==200
        server.sessions[sid]["schedule_submissions"] = {}
        compact = await client.put('/api/sessions/'+sid+'?view=summary',json={'pinned':True})
        summary = compact.json()["session"]
        assert summary["id"] == sid and summary["pinned"] and "messages" not in summary and "schedule_submissions" not in summary
        legacy = (await client.put('/api/sessions/'+sid,json={'pinned':False})).json()["session"]
        assert "messages" in legacy and "schedule_submissions" not in legacy
        assert "schedule_submissions" in server.session_store.confirmed_records()[sid]
        assert not server.session_store.load()[sid]['pinned']
        gate=asyncio.Event()
        async def waiting():
            await gate.wait()
            yield {'type':'done'}
        run=server.agent_run_coordinator().start(sid,waiting,metadata={"mode":"viniper","model":"fixture","permission_mode":"ask"})
        await check_rejected_queue_upload(client,sid)
        blocked=await client.delete('/api/sessions/'+sid)
        assert blocked.status_code==409 and sid in server.sessions,blocked.text
        gate.set();await run.task
        assert (await client.delete('/api/sessions/'+other_id)).status_code==200
        # The permission selector no longer exists. Omitted client fields must
        # use the stored policy, including conversations created before 2.2.2.
        for permission in ('ask','review','fullAccess'):
            server.sessions[sid]['permission_mode']=permission
            for task_mode in ('execute','plan'):
                reply=await client.post('/api/runs/'+sid,json={'mode':'viniper','message':'fixture','task_mode':task_mode,'reasoning':'off'})
                assert reply.status_code==200 and 'fixture accepted' in reply.text,reply.text
                assert requests[-1][1]['permission_mode']==permission,(permission,requests[-1],server.sessions[sid]['permission_mode'])
                assert server.sessions[sid]['permission_mode']==permission
                assert server.sessions[sid]['task_mode']==task_mode
            goal=await client.post('/api/goals',json={'session_id':sid,'prompt':'future goal','reasoning':'off'})
            assert goal.status_code==200,goal.text
            assert goal.json()['goal']['permission_mode']==permission,goal.text
            assert server.sessions[sid]['task_mode'] == 'plan'
            assert (await client.delete('/api/goals/'+goal.json()['goal']['id'])).status_code==200
            stale=await client.post('/api/runs/'+sid,json={'mode':'viniper','message':'stale client','permission_mode':'fullAccess' if permission=='ask' else 'ask'})
            assert stale.status_code==409,stale.text
        assert (await client.delete('/api/sessions/'+sid)).status_code==200
        for path in (f'/api/sessions/{sid}',f'/api/runs/{sid}/queue',f'/api/skills?mode=viniper&session_id={sid}'):
            r=await client.get(path);assert r.status_code==404,(path,r.text)
        assert sid not in server.sessions
        assert not (await client.get('/api/sessions')).json()['sessions']
        invalid=await client.post('/api/schedules',json={'title':'invalid','prompt':'example','cron':'bad','workdir':str(root)})
        assert invalid.status_code==400 and not server.sessions
        scheduled=await client.post('/api/schedules',json={'title':'fixture','prompt':'future work','cron':'0 9 * * *','workdir':str(root),'permission_mode':'ask'})
        assert scheduled.status_code==200,scheduled.text
        schedule_sid=scheduled.json()['schedule']['native_session_id']
        assert schedule_sid in server.sessions and len(server.sessions)==1
        await check_removed_workspace_binding(client)
        await check_archived_cli_session(client)
    print('V2_SESSION_LIFECYCLE_PASS')
asyncio.run(main())
