"""Two native sessions select different local addresses for the same protocol profile."""
import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import sqlite3
from threading import Thread

root = Path(sys.argv[1]).resolve()
repo = Path(__file__).resolve().parents[2]
assert root.is_relative_to(repo / "codex")
os.environ.update(VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK="0", VINIPER_LOCAL_AGENT_PROFILE=str(root / "no-profile.json"))
sys.path.insert(0, str(repo / "resources/viniper-ui"))
from harness_application_port import HarnessApplicationPort

def service(label, seen):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((label, body["messages"][-1]["content"].split()[-1]))
            chunk = {"choices": [{"delta": {"content": "完成 " + label}, "finish_reason": "stop"}]}
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode())

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    return server

async def check():
    seen = []
    servers = [service(label, seen) for label in ("A", "B")]
    projects = [root / "课程", root / ("课程 " if os.name != "nt" else "课程 B")]
    for project in projects:
        project.mkdir()
    port = HarnessApplicationPort(runtime_data_root=root / "data")
    try:
        await port.control("harness.snapshot")
        async def run(i):
            label = ("A", "B")[i]
            prompt = "本轮不使用工具，直接回答 " + label
            events = [e async for e in port.stream(session_id="native-" + label, prompt=prompt, user_text=prompt,
                      model="route-model", workdir=str(projects[i]), provider_id="custom",
                      base_url=f"http://127.0.0.1:{servers[i].server_port}/v1/chat/completions",
                      host_secret_value="local-test-only")]
            assert events[-1]["status"] == "run.completed", events[-1]["status"]
        await asyncio.wait_for(asyncio.gather(run(0), run(1)), timeout=18)
        assert sorted(seen) == [("A", "A"), ("B", "B")], seen
        database = sqlite3.connect((port.runtime_data_root / "harness.sqlite").as_uri() + "?mode=ro", uri=True)
        try:
            retained = {row[0] for row in database.execute("SELECT working_directory FROM sessions")}
            assert {str(project) for project in projects} <= retained, retained
        finally:
            database.close()
        print("PASS native concurrent submissions reached their own selected endpoints and retained their exact project roots.")
    finally:
        await port.shutdown()
        for server in servers:
            server.shutdown()
            server.server_close()

asyncio.run(check())
