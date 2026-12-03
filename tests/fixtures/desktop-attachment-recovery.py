"""Reopen interrupted goal and queued attachments through the desktop HTTP host."""
import asyncio
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

repository = Path(__file__).resolve().parents[2]
residue = repository / "codex/运行残留"


async def worker(root, phase, owner, outcome):
    import httpx
    assert root.resolve().is_relative_to(residue)
    for key in list(os.environ):
        if key.startswith(("VINIPER_", "CLAUDE_", "ANTHROPIC_", "OPENAI_", "DEEPSEEK_")):
            del os.environ[key]
    os.environ.update(VINIPER_UI_DATA_DIR=str(root / "desktop"), VINIPER_UI_DEFAULT_WORKSPACE_ROOT=str(root),
                      VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK="0", VINIPER_UI_DEMO_ONLY="1",
                      VINIPER_LOCAL_AGENT_PROFILE=str(root / "absent"), CLAUDE_CONFIG_DIR=str(root / "claude"))
    sys.path.insert(0, str(repository / "resources/viniper-ui"))
    import server
    from attachment_store import attachment_message_items
    from unittest.mock import patch
    from agent_queue import QueueStorageError
    from atomic_file import write_json
    sid = "cold-" + owner
    raw = [{"name": "题图.txt", "data": "YWJj"}, {"name": "端点.txt", "data": "ZGVm"}]
    port = server.VINIPER_TRANSPORT.application_port
    folder = server.attachment_store.directory(sid)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app),
                                 base_url="http://127.0.0.1:17373") as client:
        if phase == "write":
            server.create_session_record(sid, name="核对附件", workdir=str(root))
            folder.mkdir(parents=True)
            (folder / "previous.txt").write_bytes(b"previous")
            if owner == "direct":
                coordinator = server.agent_run_coordinator()
                actual_start = coordinator.start_session_turn
                def interrupt(*args, **kwargs):
                    if outcome == "committed":
                        actual_start(*args, **kwargs)
                    os._exit(73)
                with patch.object(coordinator, "start_session_turn", side_effect=interrupt):
                    await client.post(f"/api/runs/{sid}", json={"message":"整理资料", "model":"demo-default", "attachments":raw})
                raise AssertionError("expected process interruption during direct admission")
            if owner == "queue":
                queue = server.agent_queue_store()
                def write(path, value, **kwargs):
                    if outcome == "committed":
                        write_json(path, value, **kwargs)
                    raise OSError("queue write acknowledgement interrupted")
                def unavailable():
                    if outcome == "refused":
                        os._exit(73)
                    raise QueueStorageError("queue readback interrupted")
                with patch("agent_queue.write_json", side_effect=write), patch.object(queue, "_load", side_effect=unavailable), \
                     patch.object(server.agent_run_coordinator(), "run_metadata", return_value={"model":"demo-default", "permission_mode":"ask"}):
                    response = await client.post(f"/api/runs/{sid}/queue", json={"message": "排队", "attachments": raw})
                    assert response.status_code == 503, response.status_code
                os._exit(73)
            await server.goal_service().initialize()
            if outcome == "refused":
                with sqlite3.connect(port.runtime_data_root / "harness.sqlite") as db:
                    db.execute("CREATE TRIGGER refuse_goal BEFORE INSERT ON settings WHEN NEW.key='viniper.goals.v2' "
                               "BEGIN SELECT RAISE(ABORT,'fixture refusal'); END")
            actual_control = port.control
            async def interrupt(op, **kwargs):
                if op == "goals.save":
                    try:
                        await actual_control(op, **kwargs)
                    except RuntimeError:
                        assert outcome == "refused"
                    else:
                        assert outcome == "committed"
                    raise OSError("lost write reply")
                if op == "goals.load":
                    # Neither the call nor its readback can complete before the desktop disappears.
                    os._exit(73)
                return await actual_control(op, **kwargs)
            port.control = interrupt
            await client.post("/api/goals", json={"session_id": sid, "prompt": "整理资料", "attachments": raw})
            raise AssertionError("host unexpectedly returned after the simulated crash")
        async with server.lifespan(server.app):
            assert (folder / "previous.txt").read_bytes() == b"previous"
            files = sorted(p for p in server.ATTACHMENTS_DIR.rglob("*") if p.is_file() and p.name != "previous.txt")
            if phase == "incomplete":
                assert len(files) == 2 and all(".pending-runs" in p.parts for p in files), (
                    "a contradictory message was accepted as proof that staged files can be discarded", files)
                return
            if outcome == "refused":
                assert not files, f"refused {owner} left {len(files)} files after a cold reopen"
            else:
                if owner == "direct":
                    history = (await client.get("/api/sessions/" + sid)).json()["messages"]
                    rows = [m for m in history if m["role"] == "user"]
                    assert len(rows) == 1 and rows[0]["content"] == "整理资料", history
                    assert len(history) == 2 and history[-1].get("error") == "backend_restarted", history
                    assert history[-1]["retryable"] and not history[-1].get("pending")
                    assert len(files) == 2
                    for item, expected in zip(rows[0]["attachments"], (b"abc", b"def"), strict=True):
                        assert Path(item["path"]).read_bytes() == expected
                        assert (await client.get(item["url"])).content == expected
                    assert not server.agent_run_coordinator().has_active(sid)
                    return
                if owner == "queue":
                    rows = (await client.get(f"/api/runs/{sid}/queue")).json()["items"]
                    assert len(rows) == 1 and rows[0]["status"] == "paused"
                else:
                    rows = list((await port.control("goals.load"))["goals"].values())
                assert len(rows) == 1 and len(files) == 2, (owner, outcome, len(files))
                records = rows[0]["attachments"]
                for item, expected in zip(records, (b"abc", b"def"), strict=True):
                    assert Path(item["path"]).read_bytes() == expected
                    url = attachment_message_items([item], sid)[0]["url"]
                    response = await client.get(url)
                    assert response.status_code == 200 and response.content == expected
            if owner == "direct":
                assert not (await client.get("/api/sessions/" + sid)).json()["messages"]
                return
            url, field = ("/api/goals", "goals") if owner == "goal" else (f"/api/runs/{sid}/queue", "items")
            rows = (await client.get(url)).json()[field]
            assert len(rows) == int(outcome == "committed")


if __name__ == "__main__":
    if len(sys.argv) > 1:
        asyncio.run(worker(Path(sys.argv[1]), *sys.argv[2:]))
    else:
        residue.mkdir(parents=True, exist_ok=True)
        for owner, outcome in ((o, r) for o in ("direct", "queue", "goal") for r in ("committed", "refused")):
            with tempfile.TemporaryDirectory(dir=residue, prefix="goal-reopen-") as tmp:
                command = [sys.executable, "-I", "-B", __file__, tmp]
                interrupted = subprocess.run([*command, "write", owner, outcome], timeout=20)
                assert interrupted.returncode == 73, interrupted.returncode
                if owner == "direct" and outcome == "committed":
                    catalogue = Path(tmp) / "desktop/sessions.json"
                    original = catalogue.read_bytes()
                    rows = json.loads(original)
                    rows["cold-direct"]["messages"][0]["role"] = "assistant"
                    catalogue.write_text(json.dumps(rows))
                    subprocess.run([*command, "incomplete", owner, outcome], check=True, timeout=20)
                    catalogue.write_bytes(original)
                subprocess.run([*command, "reopen", owner, outcome], check=True, timeout=20)
                print("PASS fresh desktop process:", owner, outcome, flush=True)
