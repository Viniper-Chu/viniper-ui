"""Verify metering failures through the same stream and HTTP endpoints as desktop chat."""
import asyncio
import json
import os
import sys
import tempfile
from time import monotonic
from pathlib import Path
from unittest.mock import patch

repo = Path.cwd()
sys.path.insert(0, str(repo / "resources/viniper-ui"))


def check_recovery(root):
    from context_usage import ContextUsageLedger
    from daily_usage import DailyUsageLedger
    from datetime import date

    for kind in ("context", "daily"):
        path = root / (kind + "-recovered.json")
        path.write_text('{"truncated":')
        ledger = ContextUsageLedger(path) if kind == "context" else DailyUsageLedger(path)
        if kind == "context":
            ledger.record_estimate("current", 19, model="demo", context_limit=100)
            collection = "sessions"
            prior = {"current": {"extension": "keep"}, "unrelated": {"future": 8}}
        else:
            ledger.record_event("current", "s", {"usage": {"input_tokens": 19}}, mode="viniper")
            collection = "runs"
            prior = {"current": {"date":date.today().isoformat(), "mode":"viniper", "input_tokens":21,
                                 "extension":"keep"}, "unrelated": {"future":8}}
        assert path.read_text() == '{"truncated":' and not ledger.flush()
        path.write_text(json.dumps({collection:prior, "extension":"top"}))
        with patch("usage_records.monotonic",return_value=monotonic() + 3):
            if kind == "context":
                assert ledger.get("current").used_tokens == 19
            else:
                assert ledger.daily(mode="viniper")["total_tokens"] == 21
        restored = json.loads(path.read_text())
        assert restored["extension"] == "top" and restored[collection]["unrelated"] == {"future":8}
        assert restored[collection]["current"]["extension"] == "keep"
        assert restored[collection]["current"]["input_tokens" if kind == "daily" else "used_tokens"] == (21 if kind=="daily" else 19)

    path = root / "future-version.json"
    source = '{"version":2,"runs":{"old":{"value":123}}}'
    path.write_text(source)
    ledger = DailyUsageLedger(path)
    ledger.record_event("new", "s", {"usage":{"output_tokens":4}}, mode="viniper")
    assert not ledger.flush() and path.read_text() == source


async def check_catalogue_projection(server, client):
    sample = {f"session-{n}": {"mode": "viniper", "messages": [], "created": n} for n in range(64)}
    with (patch.object(server, "sessions", sample),
          patch.object(server, "effective_model_options", wraps=server.effective_model_options) as models,
          patch.object(server, "coordinated_run_snapshot", wraps=server.coordinated_run_snapshot) as runs):
        rows = (await client.get("/api/sessions")).json()["sessions"]
        assert len(rows) == 64 and all(row["model"] == row["context_usage"]["model"] for row in rows)
        assert (models.call_count, runs.call_count) == (1, len(rows)), (models.call_count, runs.call_count)
        home = (await client.get("/api/sessions/last")).json()["session"]
        detail = (await client.get("/api/sessions/" + home["session_id"])).json()
        assert home == detail and home["session_id"] == rows[0]["id"]
        assert "messages" not in rows[0] and home["messages"] == []


async def check(root):
    for key in list(os.environ):
        if key.startswith(("VINIPER_", "ANTHROPIC_", "OPENAI_", "CLAUDE_")):
            os.environ.pop(key)
    os.environ.update(VINIPER_UI_PORT="17959", VINIPER_UI_DATA_DIR=str(root / "desktop"),
                      VINIPER_UI_DEFAULT_WORKSPACE_ROOT=str(root / "work"), VINIPER_UI_DEMO_ONLY="1",
                      VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK="0", CLAUDE_CONFIG_DIR=str(root / "empty"),
                      VINIPER_LOCAL_AGENT_PROFILE=str(root / "absent.json"))
    import httpx
    import server
    from context_usage import ContextUsageLedger
    from daily_usage import DailyUsageLedger

    work = root / "work"
    work.mkdir()
    sid = "meter-session"
    server.create_session_record(sid, name="计量验收", workdir=str(work))
    context, daily = server.context_usage_ledger(), server.daily_usage_ledger()
    context.record_estimate(sid, 8, model="demo-default", context_limit=4096)
    original_context = context.path.read_bytes()
    effect = work / "合成成果.txt"
    bodies = []

    class Port:
        async def stream(self, **request):
            bodies.append(request["prompt"])
            def envelope(event):
                return {"type": "provider.event", "event": event}
            yield envelope({"type": "tool_start", "tool_name": "project.write", "call_id": "fixture", "read_only": False})
            with effect.open("x") as file:
                file.write("只执行了一次")
            yield envelope({"type": "tool_result", "tool_name": "project.write", "call_id": "fixture", "status": "success"})
            for invalid in ({}, {"input_tokens": True}, {"input_tokens": "invalid"}, {"input_tokens": -1}):
                yield envelope({"type": "context_budget", "context_tokens": 4096, **invalid})
            yield envelope({"type": "context_budget", "input_tokens": 91, "context_tokens": 4096, "output_reserved": 512})
            yield envelope({"type": "turn_usage", "run_id": "viniper__run__meter", "source": "estimated", "turn_usage": {"input_tokens": 80, "output_tokens": 45, "cache_read_input_tokens": 10, "prompt_ms": 200, "reasoning_tokens": 9}})
            yield envelope({"type": "turn_usage", "run_id": "viniper__run__meter", "source": "provider", "turn_usage": {"input_tokens": 20, "output_tokens": 5}})
            yield envelope({"type": "text", "content": "成果已回读。"})
            yield envelope({"type": "turn_usage", "run_id": "viniper__run__meter", "source": "provider", "turn_usage": {"input_tokens": 20, "output_tokens": 12, "total_tokens": 39}})
            yield envelope({"type": "turn_usage", "run_id": "viniper__run__meter", "source": "estimated", "turn_usage":{"input_tokens":300,"output_tokens":50}})

    server.VINIPER_TRANSPORT = server.HarnessRuntimeTransport(Port())
    replace = os.replace
    def reject_meter(source, target):
        if Path(target) in {context.path, daily.path}:
            raise OSError("fixture meter disk unavailable")
        return replace(source, target)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://127.0.0.1:17959") as client:
        await check_catalogue_projection(server, client)
        with patch("os.replace", side_effect=reject_meter):
            reply = await client.post("/api/runs/" + sid, json={"mode": "viniper", "message": "本轮只执行一次"})
            frames = [json.loads(line[6:]) for line in reply.text.splitlines() if line.startswith("data: ")]
            kinds = [frame["type"] for frame in frames]
            assert reply.status_code == 200 and "error" not in kinds and kinds[-1] == "done", kinds
            live, = [frame["usage"] for frame in frames if frame["type"] == "usage"]
            assert (live["model"], live["context_limit"], live["used_tokens"]) == ("demo-default", 4096, 91), live
            projected = (await client.get("/api/sessions/" + sid + "/usage")).json()["usage"]
            assert projected["used_tokens"] == 91 and projected.get("storage_pending") is True, projected
            assert live["provider"] == "demo" and live["capacity_source"] == "本轮模型请求", live
            assert projected["source"] == "estimated" and projected["context_limit"] == 1048576, projected
            assert server.model_capacity_metadata("unlisted", provider_id="custom")["context_window"] == 0
            final = frames[-1]["turn_usage"]
            assert (final["source"], final["input_tokens"], final["total_tokens"]) == ("provider", 20, 39), final
            assert not final.get("cache_hit_ratio") and "prompt_ms" not in final and "reasoning_tokens" not in final
            assert (await client.get("/api/usage/daily?mode=viniper")).json()["total_tokens"] == 39
            assert context.path.read_bytes() == original_context
        assert server.session_store.load()[sid]["messages"][-1]["content"] == "成果已回读。"
        assert effect.read_text() == "只执行了一次" and len(bodies) == 1
        with patch("usage_records.monotonic", return_value=monotonic() + 3):
            restored = (await client.get("/api/sessions/" + sid + "/usage")).json()["usage"]
            assert not restored.get("storage_pending")
            assert not (await client.get("/api/usage/daily?mode=viniper")).json().get("storage_pending")
        reopened = ContextUsageLedger(context.path)
        saved = reopened.describe(sid)
        assert (saved["model"], saved["context_limit"], saved["used_tokens"], saved["source"]) == ("demo-default", 4096, 91, "real")
        assert reopened.describe(sid, model="demo-default", context_limit=4096, provider="different")["source"] == "estimated"
        assert reopened.get(sid).source == "real"
        assert reopened.record_budget("zero", {"input_tokens": 0, "context_tokens": 4096}, model="demo-default")["source"] == "real"
        assert reopened.get("new").source == "unavailable"
        with (patch.dict(server.sessions, {sid: {**server.sessions[sid], "discussion": True}}),
              patch.object(server, "_context_usage_ledger", reopened)):
            room = (await client.get("/api/sessions/" + sid)).json()["context_usage"]
            keys = ("model", "provider", "context_limit", "used_tokens", "max_output_tokens", "source")
            assert tuple(room[k] for k in keys) == tuple(live[k] for k in keys), (room, live)
            preview = (await client.get("/api/sessions/" + sid + "/usage?model=deepseek-flash")).json()["usage"]
            assert preview["source"] == "estimated" and preview["context_limit"] == 1048576
        assert list(json.loads(daily.path.read_text())["runs"]) == ["viniper__run__meter"]
        total = DailyUsageLedger(daily.path).daily(mode="viniper")
        assert (total["run_count"], total["total_tokens"]) == (1, 39), total
    await server.agent_run_coordinator().shutdown()


if __name__ == "__main__":
    residue = repo / "codex/运行残留"
    residue.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=residue, prefix="native-usage-") as tmp:
        asyncio.run(check(Path(tmp)))
        check_recovery(Path(tmp))
    print("NATIVE_USAGE_PASS")
