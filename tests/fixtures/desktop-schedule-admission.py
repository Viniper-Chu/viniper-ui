"""Exercise schedule creation through the desktop HTTP and the actual SQLite bridge."""
import asyncio
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

repo = Path(__file__).resolve().parents[2]
residue = repo / "codex/运行残留"


async def exercise(root, phase):
    import httpx
    for key in list(os.environ):
        if key.startswith(("VINIPER_", "CLAUDE_", "ANTHROPIC_", "OPENAI_", "DEEPSEEK_")):
            del os.environ[key]
    os.environ.update(VINIPER_UI_DATA_DIR=str(root/"desktop"), VINIPER_UI_DEFAULT_WORKSPACE_ROOT=str(root),
                      VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK="0", VINIPER_DEMO_FIXTURE="pending-tool",
                      VINIPER_LOCAL_AGENT_PROFILE=str(root/"absent"), CLAUDE_CONFIG_DIR=str(root/"claude"))
    sys.path.insert(0, str(repo/"resources/viniper-ui"))
    import server
    key = "3d"*16
    body = {"submission_id":key, "title":"端点复核", "prompt":"检查参数题", "cron":"0 9 1 1 *", "workdir":str(root)}
    port = server.VINIPER_TRANSPORT.application_port
    real = port.control
    async def definitions():
        return [row for row in (await real("scheduler.snapshot"))["definitions"] if row["status"] != "deleted"]

    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app,raise_app_exceptions=False),
                                     base_url="http://127.0.0.1:17373") as client:
            if phase == "withdraw":
                async def interrupted_delete(op, **args):
                    if op == "scheduler.create":
                        raise RuntimeError("fixture registration unavailable")
                    if op == "scheduler.delete":
                        os._exit(73)
                    return await real(op, **args)
                with patch.object(port, "control", side_effect=interrupted_delete):
                    submitted = await client.post("/api/schedules", json=body)
                    assert submitted.status_code == 202
                    await client.delete("/api/schedules/" + submitted.json()["schedule"]["id"])
                raise AssertionError("delete request never reached the bridge")
            if phase == "withdraw-reopen":
                async with server.lifespan(server.app):
                    for _ in range(150):
                        if not server.schedule_host().admissions.pending():
                            break
                        await asyncio.sleep(0.04)
                    assert not server.schedule_host().admissions.pending()
                    assert not await definitions(), "reopen enabled a request already submitted for removal"
                return
            if phase == "incoming" or phase == "committed":
                async def interrupt(op, **args):
                    if op == "scheduler.create":
                        if phase == "committed":
                            await real(op, **args)
                        os._exit(73)
                    return await real(op, **args)
                with patch.object(port, "control", side_effect=interrupt):
                    await client.post("/api/schedules", json=body)
                raise AssertionError("test process did not reach registration")
            if phase == "reopen":
                async with server.lifespan(server.app):
                    for _ in range(150):
                        if not server.schedule_host().admissions.pending():
                            break
                        await asyncio.sleep(0.04)
                    rows = (await client.get("/api/schedules")).json()["schedules"]
                    assert len(rows) == 1 and rows[0]["enabled"] and not server.schedule_host().admissions.pending()
                    sid = rows[0]["native_session_id"]
                    assert (await client.get("/api/sessions/"+sid)).is_success
                    replay = await client.post("/api/schedules", json=body)
                    assert replay.status_code == 200 and replay.json()["schedule"]["id"] == rows[0]["id"]
                    assert len(await definitions()) == 1 and len(server.sessions) == 1
                return
            assert (await client.post("/api/schedules", json=dict(body, cron="bad"))).status_code == 400
            missing = await client.post("/api/schedules", json=dict(body,workdir=str(root/"missing-project")))
            assert missing.status_code == 400 and not server.sessions and not await definitions(), missing.text
            with patch.object(server.session_store,"_write",side_effect=OSError("fixture catalogue refused")):
                rejected = await client.post("/api/schedules", json=body)
            assert rejected.status_code >= 400 and not await definitions() and not server.sessions

            async def unavailable(op, **args):
                if op == "scheduler.create":
                    raise RuntimeError("registration unavailable")
                return await real(op, **args)
            with patch.object(port, "control", side_effect=unavailable):
                accepted = await client.post("/api/schedules", json=body)
                assert accepted.status_code == 202, accepted.text
                pending, = (await client.get("/api/schedules")).json()["schedules"]
                assert not pending["enabled"] and pending["status"] == "pending-registration"
                assert not await definitions()
                sid, = server.sessions
                first_id = pending["id"]
            retried = await client.patch("/api/schedules/"+first_id,json={"action":"retry-registration"})
            assert retried.is_success and len(await definitions()) == 1 and not server.schedule_host().admissions.pending()

            existing = dict(body, session_id=sid, submission_id="a2"*16)
            async def lost_response(op, **args):
                result = await real(op, **args)
                return {} if op == "scheduler.create" else result
            with patch.object(port,"control",side_effect=lost_response):
                retained = await client.post("/api/schedules",json=existing)
            assert retained.status_code == 200 and len(server.sessions) == 1 and len(await definitions()) == 2
            with patch.object(port,"control",side_effect=unavailable):
                deferred = await client.post("/api/schedules",json=dict(existing,submission_id="31"*16))
                assert deferred.status_code == 202
                removed = await client.delete("/api/schedules/"+deferred.json()["schedule"]["id"])
                assert removed.is_success and not server.schedule_host().admissions.pending()
            assert len(await definitions()) == 2

            write = server.session_store._write
            def replace_then_disconnect(serialized):
                write(serialized)
                raise OSError("fixture native snapshot acknowledgement lost")
            with patch.object(server.session_store, "_write", side_effect=replace_then_disconnect):
                recovered = await client.post("/api/schedules", json=dict(body, submission_id="74"*16))
            assert recovered.status_code == 200, "durable owner and request were lost after replacement"
            record = recovered.json()["schedule"]
            assert record["enabled"] and len(await definitions()) == 3
            assert len(server.sessions) == len(server.session_store.confirmed_records()) == 2
            assert not server.schedule_host().admissions.pending()
            detached = "detached"
            server.create_session_record(detached, workdir=str(root))
            cleared = await client.post("/api/workspaces/remove", json={"session_id":detached, "confirm":True})
            assert cleared.is_success and server.sessions[detached]["workdir"] == ""
            scheduled = await client.post("/api/schedules", json=dict(body, session_id=detached, submission_id="5c"*16, workdir=""))
            assert scheduled.status_code == 200, scheduled.text
            assert (await client.get("/api/sessions/"+detached)).json()["workdir"] == "", "creating a schedule rebound the workspace"
            assert server.session_store.confirmed_records()[detached]["workdir"] == ""
            assert (await client.delete("/api/schedules/"+scheduled.json()["schedule"]["id"])).is_success

            acknowledged = False
            async def ambiguous(op, **args):
                nonlocal acknowledged
                if op == "scheduler.snapshot" or (acknowledged and op == "scheduler.prepare"):
                    return {}
                result = await real(op, **args)
                if op == "scheduler.create":
                    acknowledged = True
                    return {}
                return result
            with patch.object(port, "control", side_effect=ambiguous):
                uncertain = await client.post("/api/schedules", json=dict(existing,submission_id="b2"*16))
                assert uncertain.status_code == 202
                unconfirmed = uncertain.json()["schedule"]
                assert unconfirmed["status"] == "registration-unknown" and unconfirmed["enabled"] is None, unconfirmed
                partial = (await client.get("/api/schedules")).json()
                assert partial["complete"] is False and partial["schedules"] == [unconfirmed], partial
            reconciled = await client.patch("/api/schedules/"+unconfirmed["id"],json={"action":"retry-registration"})
            assert reconciled.is_success and len(await definitions()) == 4 and not server.schedule_host().admissions.pending()
    finally:
        await port.shutdown()


if __name__ == "__main__":
    if len(sys.argv) > 1:
        root = Path(sys.argv[1]).resolve()
        assert root.is_relative_to(residue)
        asyncio.run(exercise(root, sys.argv[2]))
    else:
        residue.mkdir(parents=True, exist_ok=True)
        for phase in ("ordinary", "incoming", "committed", "withdraw"):
            with tempfile.TemporaryDirectory(dir=residue, prefix="schedule-admission-") as tmp:
                command = [sys.executable, "-I", "-B", __file__, tmp]
                result = subprocess.run([*command, phase], timeout=30)
                assert result.returncode == (0 if phase == "ordinary" else 73), (phase, result.returncode)
                if phase != "ordinary":
                    subprocess.run([*command, "withdraw-reopen" if phase == "withdraw" else "reopen"], check=True, timeout=30)
                print("PASS desktop schedule registration:", phase, flush=True)
