"""Exercise native session persistence through the actual host entry points."""
import asyncio
import json
import os
from pathlib import Path
import sys
from threading import Timer
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

root = Path(sys.argv[1]).resolve()
assert root.is_relative_to((Path.cwd() / "codex/运行残留").resolve())
for key in list(os.environ):
    if key.startswith(("VINIPER_", "CLAUDE_", "ANTHROPIC_", "OPENAI_")):
        del os.environ[key]
os.environ.update(VINIPER_UI_DATA_DIR=str(root), VINIPER_UI_DEFAULT_WORKSPACE_ROOT=str(root),
                  VINIPER_HARNESS_DATA_ROOT=str(root / "harness"), CLAUDE_CONFIG_DIR=str(root / "claude"),
                  VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK="0")
if sys.argv[2] in {"two-store-removal", "retained-goal"}:
    work = root / "project"
    work.mkdir()
    os.environ.update(VINIPER_UI_DATA_DIR=str(root / "desktop"), VINIPER_UI_DEFAULT_WORKSPACE_ROOT=str(work))
sys.path.insert(0, str(Path.cwd() / "resources/viniper-ui"))
if sys.argv[2] in {"profile-root", "formal-root"}:
    os.environ.pop("VINIPER_UI_DATA_DIR")
    os.environ.pop("VINIPER_HARNESS_DATA_ROOT")
    profile = "formal-runtime" if sys.argv[2] == "formal-root" else "stable"
    os.environ.update(VINIPER_UI_PROFILE=profile, VINIPER_UI_PREVIEW="1", VINIPER_UI_RUN_TIMEOUT="inherit",
                      VINIPER_UI_STREAM_READ_CHUNK_SIZE="default", VINIPER_UI_TOOL_FINALIZATION_BUDGET="auto",
                      VINIPER_UI_MAX_ATTACHMENT_BYTES="4194304")
    with patch.object(Path, "home", return_value=root), patch.dict(os.environ, {"APPDATA":str(root / "roaming")}):
        import server
        port = server.VINIPER_TRANSPORT.application_port
        assert server.ACTIVE_PROFILE == profile and not server.PREVIEW_MODE, (server.ACTIVE_PROFILE,profile)
        assert server.MAX_ATTACHMENT_BYTES == 4194304
        assert port.runtime_data_root == server.DATA_DIR / "harness-runtime", (port.runtime_data_root, server.DATA_DIR)
        assert port.runtime_data_root.is_relative_to(root)
        async def run_profile():
            try:
                snap = await port.control("harness.snapshot")
                assert snap and (port.runtime_data_root / "harness.sqlite").is_file()
                assert server.is_application_data_path(port.runtime_data_root)
            finally:
                await port.shutdown()
        asyncio.run(run_profile())
        from harness_application_port import harness_storage_parent
        old = root / "old"
        directory = old / "harness-runtime"
        directory.mkdir(parents=True)
        assert harness_storage_parent(server.DATA_DIR, old) == server.DATA_DIR
        (directory / "native-session-map.json").write_text("{}")
        assert harness_storage_parent(server.DATA_DIR, old) == old
        with patch.dict(os.environ, {"VINIPER_UI_DATA_DIR":str(root / "selected")}):
            assert harness_storage_parent(server.DATA_DIR, old) == root / "selected"
            with patch.dict(os.environ, {"VINIPER_HARNESS_DATA_ROOT":str(root / "separate")}):
                assert harness_storage_parent(server.DATA_DIR, old) == root / "separate"
    sys.exit(0)
if sys.argv[2] == "asgi-recovery":
    # The ASGI entry owns startup just as it does shutdown.
    import session_snapshot_store
    source = {"s": {"id": "s", "mode": "viniper", "workdir": str(root), "last_run_status": "running",
                    "messages": [{"role": "assistant", "content": "已生成部分", "pending": True}]}}
    (root / "sessions.json").write_text(json.dumps(source))
    original = session_snapshot_store.SessionSnapshotStore.load
    with patch.object(session_snapshot_store.SessionSnapshotStore, "load", autospec=True, side_effect=original) as loads:
        import server
        async def check():
            async with server.lifespan(server.app):
                row = server.sessions["s"]
                assert row["last_run_status"] == "failed" and row["messages"][0].get("error") == "backend_restarted", row
                assert row["messages"][0]["content"] == "已生成部分" and not row["messages"][0].get("pending")
            assert loads.call_count == 1, "startup hydrated the same session catalogue more than once"
            assert json.loads(server.SESSIONS_FILE.read_text())["s"]["messages"] == row["messages"]
        asyncio.run(check())
    sys.exit(0)
if sys.argv[2] == "legacy-goals":
    (root / "goals.json").write_text('{"g":{"max_turns":"bad"}}')
import server

mode = sys.argv[2]
if mode in {"corrupt", "recover"}:
    server.recover_interrupted_sessions()
    if mode == "recover":
        assert server.sessions["s1"]["name"] == "从备份恢复的会话"
        assert json.loads(server.SESSIONS_FILE.with_suffix(".json.bak").read_text())["s1"]["name"] == "从备份恢复的会话"
        print("RECOVERED_OK")
elif mode == "two-store-removal":
    import sqlite3

    async def check_removal():
        port = server.VINIPER_TRANSPORT.application_port
        sid = "two-store"
        try:
            server.create_session_record(sid, name="保留记录", workdir=str(work))
            row = dict(native_session_id=sid, workdir=str(work), model="demo-default", provider_id="demo")
            owner = (await port.control("sessions.ensure",sessions=[row]))["ensured"][0]["harness_session_id"]
            other = (await port.control("sessions.ensure",sessions=[dict(row,native_session_id="unrelated")]))["ensured"][0]["harness_session_id"]
            frames = [e async for e in port.stream(session_id=sid,model="demo-default",provider_id="demo",workdir=str(work),prompt="你是谁")]
            assert frames[-1]["status"]=="run.completed"
            dbpath = port.runtime_data_root / "harness.sqlite"
            mapping = port.runtime_data_root / "native-session-map.json"
            with patch.object(server.session_store,"_write",side_effect=OSError("fixture shell write failed")):
                try: await server.delete_session(sid)
                except OSError: pass
                else: raise AssertionError("failed shell write accepted")
            assert sid in server.session_store.load()
            with sqlite3.connect(dbpath) as db:
                assert db.execute("SELECT count(*) FROM messages WHERE session_id=? AND role='assistant'",(owner,)).fetchone()[0]==1
                db.execute("CREATE TRIGGER refuse_remove BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'fixture backend busy'); END")
            assert json.loads(mapping.read_text())["sessions"][sid]["harnessSessionId"]==owner
            assert (await port.control("sessions.ensure",sessions=[row]))["ensured"][0]["harness_session_id"]==owner
            pending=await server.delete_session(sid)
            assert pending.status_code==202 and sid not in server.session_store.load()
            assert server.session_store.pending_removals(sid)[sid]["owner"]==owner
            await port.shutdown()
            with sqlite3.connect(dbpath) as db: db.execute("DROP TRIGGER refuse_remove")
            old_map = mapping.read_text()
            drift = json.loads(old_map)
            drift["sessions"][sid]["harnessSessionId"]=other
            mapping.write_text(json.dumps(drift))
            try: await server.recover_session_removals()
            except OSError: pass
            else: raise AssertionError("cleanup accepted a reassigned owner")
            with sqlite3.connect(dbpath) as db:
                assert db.execute("SELECT count(*) FROM sessions WHERE session_id IN (?,?)",(owner,other)).fetchone()[0]==2
            await port.shutdown()
            mapping.write_text(old_map)
            control = port.control
            async def incomplete_reply(operation, **kwargs):
                reply = await control(operation, **kwargs)
                return {} if operation=="sessions.commit-delete" else reply
            with patch.object(port,"control",side_effect=incomplete_reply):
                try: await server.recover_session_removals()
                except OSError: pass
                else: raise AssertionError("unconfirmed removal discarded its recovery receipt")
            assert server.session_store.pending_removals(sid)[sid]["owner"]==owner
            await server.recover_session_removals()
            await server.recover_session_removals()
            with sqlite3.connect(dbpath) as db:
                assert db.execute("SELECT count(*) FROM sessions WHERE session_id=?",(owner,)).fetchone()[0]==0
                assert db.execute("SELECT count(*) FROM sessions WHERE session_id=?",(other,)).fetchone()[0]==1
            assert sid not in json.loads(mapping.read_text())["sessions"] and not server.session_store.removals.exists()
        finally: await port.shutdown()

    asyncio.run(asyncio.wait_for(check_removal(),20))
elif mode == "retained-goal":
    async def check_goal_files():
        port = server.VINIPER_TRANSPORT.application_port
        sid = "retained-goal-session"
        try:
            server.create_session_record(sid, workdir=str(work))
            store = server.attachment_store
            raw = [{"name": "端点.txt", "data": "YWJj"}]
            goal = await server.goal_service().create({"session_id": sid, "prompt": "检查端点", "attachments": raw})
            file = goal["attachments"][0]
            ordinary = Path(store.save(sid, raw)[0]["path"])
            # A completed legacy goal can own a flat file alongside this session's private uploads.
            legacy = store.save(sid, raw)[0]
            service = server.goal_service()
            async with service.edit_catalog():
                await service.put(dict(goal, id="legacy", status="complete", attachments=[legacy]))
            with patch.object(service, "read_catalog", side_effect=RuntimeError("unavailable")):
                delayed = await server.delete_session(sid)
                assert delayed.status_code == 202 and ordinary.exists() and Path(file["path"]).is_file()
            await server.recover_session_removals()
            assert sid not in server.sessions and not ordinary.exists()
            assert Path(file["path"]).is_file(), "the retained goal lost its uploaded file"
            assert Path(legacy["path"]).read_bytes() == b"abc"
            assert (await server.attachment_file(sid, file["filename"])).path.read_bytes() == b"abc"
            await port.shutdown()
            server._goal_service = None  # Reload from the durable catalogue, through a fresh bridge.
            await server.recover_session_removals()
            assert len(await server.goal_service().list(sid)) == 2
            before = (await server.list_goals(session_id=sid, mode="viniper"))["goals"]
            assert all(row.get("session_available") is False for row in before), "deleted goal owner is advertised as available"
            try:
                await server.goal_service().control(goal["id"], "continue")
            except server.HTTPException as exc:
                assert exc.status_code == 404
            else:
                raise AssertionError("orphan goal acknowledged a new run")
            assert not server.goal_service().tasks and server.goal_service().items[goal["id"]]["status"] == "paused"
            await server.delete_goal(goal["id"])
            assert not Path(file["path"]).exists() and Path(legacy["path"]).is_file()
            assert sid in server.session_store.pending_removals()
            await server.delete_goal("legacy")
            assert not store.directory(sid).exists() and sid not in server.session_store.pending_removals()
        finally:
            await port.shutdown()

    asyncio.run(asyncio.wait_for(check_goal_files(), 15))
elif mode == "instruction-edits":
    import httpx
    async def check_edits():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app),
                                     base_url="http://127.0.0.1:17373") as client:
            url = "/api/agent-instructions"
            before = (await client.get(url)).json()
            path = Path(before["path"])
            assert path.is_relative_to(root) and not before["exists"]
            first = {"mode":"viniper","content":"核对定义域","original":""}
            assert (await client.put(url,json=first)).is_success
            path.write_text("核对端点", encoding="utf-8")
            stale = await client.put(url,json=dict(first,content="检查分支",original=first["content"]))
            assert stale.status_code == 409 and stale.json()["current_content"] == "核对端点"
            assert path.read_text(encoding="utf-8") == "核对端点"
            edited = dict(first, content="检查分支和端点", original="核对端点")
            assert (await client.put(url,json=edited)).is_success
            prior = path.stat().st_mtime_ns
            assert (await client.put(url,json=edited)).is_success and path.stat().st_mtime_ns == prior
            assert (await client.put(url,json={"mode":"viniper","content":"旧客户端保存"})).is_success
            assert path.read_text(encoding="utf-8") == "旧客户端保存"
    asyncio.run(check_edits())
elif mode == "model-service-edits":
    import httpx
    async def check_model_services():
        service_id = next(iter(server.MODEL_SERVICES))
        url = f"/api/model-services/{service_id}"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app),
                                     base_url="http://127.0.0.1:17373") as client:
            first = await client.put(url, json={"models": ["model-a"], "original": []})
            assert first.status_code == 200 and first.json()["models"] == ["model-a"]
            prior_mtime = server.SETTINGS_FILE.stat().st_mtime_ns
            same = await client.put(url, json={"models": ["model-a"], "original": []})
            assert same.status_code == 200 and server.SETTINGS_FILE.stat().st_mtime_ns == prior_mtime
            # Commutative append from two editors sharing baseline ["model-a"]
            editor_a = await client.put(url, json={"models": ["model-a", "model-b"], "original": ["model-a"]})
            assert editor_a.status_code == 200 and editor_a.json()["models"] == ["model-a", "model-b"]
            editor_b = await client.put(url, json={"models": ["model-a", "model-c"], "original": ["model-a"]})
            assert editor_b.status_code == 200 and editor_b.json()["models"] == ["model-a", "model-b", "model-c"]
            # Non-commutative removal against stale baseline yields 409 with current list
            conflict = await client.put(url, json={"models": ["model-c"], "original": ["model-a"]})
            assert conflict.status_code == 409 and conflict.json()["current"] == ["model-a", "model-b", "model-c"]
            # Unrelated PUT /api/settings preserves service_models
            theme_res = await client.put("/api/settings", json={"mode": "viniper", "settings": {"appearance": {"theme": "dark"}}})
            assert theme_res.status_code == 200
            assert theme_res.json()["settings"]["service_models"][service_id] == ["model-a", "model-b", "model-c"]
            # Legacy caller omitting original replaces cleanly; validation rejects bad IDs
            legacy = await client.put(url, json={"models": ["model-final"]})
            assert legacy.status_code == 200 and legacy.json()["models"] == ["model-final"]
            invalid = await client.put(url, json={"models": ["bad:id"], "original": ["model-final"]})
            assert invalid.status_code == 400
    asyncio.run(check_model_services())
elif mode in {"legacy-goals", "legacy-goals-reopen"}:
    import httpx
    import subprocess

    async def check_migration():
        port = server.VINIPER_TRANSPORT.application_port
        source = root / "goals.json"
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app),
                                         base_url="http://127.0.0.1:17373") as client:
                if mode == "legacy-goals-reopen":
                    reply = await client.get("/api/goals")
                    assert reply.status_code == 200 and reply.json()["goals"][0]["id"] == "g"
                    return
                invalid = source.read_bytes()
                failed = await client.get("/api/goals")
                assert failed.status_code == 503 and source.read_bytes() == invalid
                assert (await port.control("goals.load"))["goals"] is None
                assert (await client.get("/api/sessions")).status_code == 200
                server.create_session_record("s", workdir=str(root))
                files = server.attachment_store.save("s", [{"name": "来源.txt", "data": "YWJj"}])
                row = {"session_id":"s", "status":"running", "title":"旧目标", "prompt":"复核",
                       "attachments":files, "skills":["math"], "reasoning":"low", "turn_count":1}
                source.write_text(json.dumps({"g":row}, ensure_ascii=False))
                response = await client.get("/api/goals")
                assert response.status_code == 200
                goal, = response.json()["goals"]
                assert goal["id"] == "g" and goal["status"] == "paused" and goal["turn_count"] == 1
                saved = (await port.control("goals.load"))["goals"]["g"]
                assert saved["attachments"] == files and saved["skills"] == ["math"] and saved["reasoning"] == "low"
                assert "session_available" not in saved and Path(files[0]["path"]).read_bytes() == b"abc"
                source.write_bytes(invalid)
        finally:
            await port.shutdown()

    asyncio.run(asyncio.wait_for(check_migration(), 10))
    if mode == "legacy-goals":
        subprocess.run([sys.executable, "-I", "-B", __file__, str(root), "legacy-goals-reopen"], check=True, timeout=9)
elif mode == "legacy-history":
    from copy import deepcopy

    async def check_history():
        port = server.VINIPER_TRANSPORT.application_port
        server.create_session_record("unrelated", name="现有工作", workdir=str(root))
        before = deepcopy(server.sessions)
        disk = server.SESSIONS_FILE.read_bytes()
        def old(sid):
            return {"id":sid, "workingDirectory":r"D:\Agent", "engineId":"viniper",
                    "createdAt":1700000000000, "updatedAt":1700000001000, "title":sid,
                    "messages":[{"id":"m1","role":"assistant","text":"原回答","createdAt":1700000001000}]}
        rows = [old("a"), old("b"), {**old("foreign"),"engineId":"claude-code"}]
        calls = []
        async def read(*, metadata_only=False, session_ids=None):
            if metadata_only:
                calls.append("headers")
                return {"sessions":[{k:v for k,v in row.items() if k!="messages"} for row in rows]}
            calls.append(session_ids)
            return {"sessions":[row for row in rows if session_ids is None or row["id"] in session_ids]}
        with patch.object(port, "session_snapshot", read):
            with patch.object(server.session_store, "_write", side_effect=OSError("fixture catalogue unavailable")):
                try: await server.project_harness_sessions()
                except OSError: pass
                else: raise AssertionError("rejected import reported success")
            assert server.sessions == before, "rejected archive import became visible"
            server.session_store.flush()
            assert server.SESSIONS_FILE.read_bytes() == disk, "rejected import was deferred to flush"
            with patch.object(server.session_store, "_write", wraps=server.session_store._write) as writes:
                calls.clear()
                accepted=await server.project_harness_sessions()
                again=await server.project_harness_sessions()
                assert writes.call_count == 1, writes.call_count
                assert calls==["headers",["a","b"],"headers"], calls
            assert (accepted["imported_count"],accepted["message_count"],again["changed"]) == (2,2,False)
            reopened=server.session_store.load()
            assert set(reopened) == {"unrelated","legacy-harness-a","legacy-harness-b"}
            assert reopened["legacy-harness-a"]["messages"][0]["content"] == "原回答"

            shell=server.sessions["legacy-harness-a"]
            local_message={"id":"native-followup","role":"user","content":"在桌面继续核对端点"}
            edited={**shell,"name":"我改的名称","pinned":True,"updated":1700000008,
                    "task_mode":"plan","messages":[*shell["messages"],local_message]}
            server.session_store.commit_record(server.sessions, shell["id"], edited)
            server.create_session_record("legacy-harness-c",name="已有的同名 ID",workdir=str(root))
            rows[0].update(title="来源更新",updatedAt=1700000010000, messages=[
                {"id":"m1","role":"assistant","text":"修订原回答","createdAt":1700000001000}])
            rows.extend([old("c"),{**old("variants"),"workingDirectory":"d:/AGENT/."},
                         {**old("nested"),"workingDirectory":"D:/Agent/other-project"}])
            result=await server.project_harness_sessions()
            assert shell is server.sessions["legacy-harness-a"] and shell["messages"][-1]==local_message
            assert [m["content"] for m in shell["messages"]]==["修订原回答",local_message["content"]]
            assert (shell["name"],shell["pinned"],shell["task_mode"])==("我改的名称",True,"plan")
            assert (result["updated_count"],result["imported_count"])==(1,2), result
            assert server.sessions["legacy-harness-c"]["name"]=="已有的同名 ID"
            assert "legacy-harness-nested" not in server.sessions
            alias,=[sid for sid,r in server.sessions.items() if r.get("source_session_id")=="c"]
            assert alias!="legacy-harness-c"
            assert not (await server.project_harness_sessions())["changed"]
            reopened=server.session_store.load()
            assert reopened[alias]["messages"][0]["content"]=="原回答"
            assert reopened[shell["id"]]["messages"][-1]==local_message
            another=reopened["legacy-harness-b"]
            server.session_store.commit_record(server.sessions,another["id"],dict(another,name="永久自定名称"))
            for revision in (12, 14):
                rows[1].update(title=f"来源 {revision}",updatedAt=(1700000000+revision)*1000,pinned=True)
                await server.project_harness_sessions()
                current=server.session_store.load()[another["id"]]
                assert current["name"]=="永久自定名称" and current["pinned"] is True

            with patch.object(port, "delete_session", AsyncMock(return_value={"deleted":True})):
                result=await server.delete_session(alias)
                assert result["deleted"] and alias not in server.sessions
                with patch.dict(server.sessions,server.session_store.load(),clear=True):
                    again=await server.project_harness_sessions()
                    assert again["imported_count"]==0 and alias not in server.sessions, "deleted history reappeared on startup"
                    assert server.sessions["legacy-harness-c"]["name"]=="已有的同名 ID"
                # An unsuccessful delete leaves its existing projection eligible for later updates.
                try:
                    with patch.object(server.session_store,"_write",side_effect=OSError("catalogue rejected")):
                        await server.delete_session(shell["id"])
                except OSError: pass
                else: raise AssertionError("delete should fail")
                rows[0]["updatedAt"]=1700000020000
                assert (await server.project_harness_sessions())["updated_count"]==1
                assert server.sessions[shell["id"]]["messages"][-1] == local_message

            undated={**old("undated"),"createdAt":0,"updatedAt":"unknown",
                     "messages":[{"role":"assistant","content":"未标日期的旧稿"}]}
            rows.append(undated)
            assert (await server.project_harness_sessions())["imported_count"]==1
            unchanged=await server.project_harness_sessions()
            assert not unchanged["changed"], "the import time became a new source revision"
            unknown=server.sessions["legacy-harness-undated"]
            assert unknown["source_updated_at"]==0
            born=unknown["created"]
            undated["messages"][0].update(content="已校订",fileReferences=[{"name":"旧讲义.pdf","size":"未知"}])
            assert (await server.project_harness_sessions())["updated_count"]==1
            assert unknown["created"]==born and unknown["messages"][0]["fileReferences"][0]["size"]==0
            undated.update(updatedAt=1700000020000)
            assert (await server.project_harness_sessions())["updated_count"]==1
            assert unknown["source_updated_at"]==1700000020 and unknown["messages"][0]["content"]=="已校订"

    async def history_check_and_close():
        try: await check_history()
        finally: await server.VINIPER_TRANSPORT.application_port.shutdown()
    asyncio.run(history_check_and_close())
elif mode == "debounce":
    # A callback can already be dispatched when Timer.cancel() is called.
    timers = []
    class Scheduled(Timer):
        def start(self):
            timers.append(self)
        def finish_dispatched(self):
            self.function(*self.args, **self.kwargs)
    with patch("threading.Timer", Scheduled):
        server.sessions["s1"] = {"name": "old"}
        server.save_sessions_to_disk(immediate=False)
        server.sessions["s1"]["name"] = "new"
        server.save_sessions_to_disk()
        timers[0].finish_dispatched()
        assert json.loads(server.SESSIONS_FILE.read_text())["s1"]["name"] == "new", "stale timer overwrote newer session"
        server.sessions["s1"]["name"] = "queued"
        server.save_sessions_to_disk(immediate=False)
        server.sessions["s1"]["name"] = "newest"
        server.save_sessions_to_disk(immediate=False)
        timers[1].finish_dispatched()
        assert json.loads(server.SESSIONS_FILE.read_text())["s1"]["name"] == "new"
        timers[2].finish_dispatched()
        assert json.loads(server.SESSIONS_FILE.read_text())["s1"]["name"] == "newest"
        server.sessions["s1"]["name"] = "on shutdown"
        server.save_sessions_to_disk(immediate=False)
        server.session_store.flush()
        timers[3].finish_dispatched()
        assert json.loads(server.SESSIONS_FILE.read_text())["s1"]["name"] == "on shutdown"

elif mode == "lifespan":
    async def verify_exit(failure):
        calls = []
        expected_error = asyncio.CancelledError() if failure == "cancel" else RuntimeError(failure)

        def service(name):
            async def shutdown():
                calls.append(name)
                if name == "coordinator":
                    server.sessions["s1"] = {"name": failure}
                    server.save_sessions_to_disk(immediate=False)
                if name == failure:
                    raise expected_error
            return SimpleNamespace(shutdown=shutdown)

        scheduler = service("scheduler")
        def start():
            if failure == "startup":
                raise expected_error
        scheduler.start = start
        from io import StringIO
        from contextlib import redirect_stderr
        capture = StringIO()
        history = AsyncMock(side_effect=RuntimeError("PRIVATE_TRANSCRIPT_FIXTURE")) if failure == "normal" else AsyncMock()
        with (redirect_stderr(capture), patch.object(server, "project_harness_sessions", history),
              patch.object(server, "schedule_host", return_value=scheduler),
              patch.object(server, "_schedule_host", scheduler),
              patch.object(server, "_goal_service", None),
              patch.object(server, "_agent_run_coordinator", service("coordinator")),
              patch.object(server.VINIPER_TRANSPORT, "application_port", service("port")),
              patch.object(Timer, "start")):
            try:
                async with server.lifespan(server.app):
                    # Services can be created lazily while the application is serving.
                    server._goal_service = service("goals")
                    if failure in {"body", "cancel"}:
                        raise expected_error
            except BaseException as error:
                assert error is expected_error, error
            else:
                assert failure == "normal", failure
        expected_order = ["scheduler", "coordinator", "port"] if failure == "startup" else ["scheduler", "goals", "coordinator", "port"]
        assert calls == expected_order, (failure, calls)
        if failure == "normal":
            assert "旧版会话同步未完成" in capture.getvalue() and "PRIVATE_TRANSCRIPT_FIXTURE" not in capture.getvalue()
        assert json.loads(server.SESSIONS_FILE.read_text())["s1"]["name"] == failure

    async def check():
        for failure in ("normal", "scheduler", "goals", "coordinator", "port", "body", "cancel", "startup"):
            await verify_exit(failure)

    asyncio.run(check())
