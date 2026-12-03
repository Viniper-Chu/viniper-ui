"""Real Harness/HTTP desktop fixture, with explicit Demo and external network disabled."""
import argparse
import json
import os
from pathlib import Path
import socket
import sys
import time
import threading

parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, required=True)
parser.add_argument("--root", type=Path, required=True)
parser.add_argument("--staged-ui", type=Path, help="Run the file-read check against this staged desktop runtime")
options = parser.parse_args()
repository = Path(__file__).resolve().parents[2]
root = options.root.resolve()
assert root.is_relative_to(repository / "codex")
root.mkdir(parents=True, exist_ok=True)
ui_root = (repository / "resources/viniper-ui") if options.staged_ui is None else options.staged_ui.resolve()
if options.staged_ui:
    assert ui_root.is_relative_to(repository / "codex/运行残留")
listener = socket.socket()
listener.bind(("127.0.0.1", options.port))
port = listener.getsockname()[1]
project = root / "project"
project.mkdir(exist_ok=True)
(project / "harness-local.txt").write_text("HARNESS_LOCAL_READ_OK\n", encoding="utf-8")
for name in list(os.environ):
    if name.startswith(("VINIPER_", "ANTHROPIC_", "CLAUDE_", "OPENAI_")):
        os.environ.pop(name, None)
os.environ.update({"VINIPER_UI_DATA_DIR": str(root / "data"),
                   "VINIPER_UI_DEFAULT_WORKSPACE_ROOT": str(project),
                   "VINIPER_UI_PORT": str(port), "VINIPER_UI_DEMO_ONLY": "1",
                   "VINIPER_HARNESS_DATA_ROOT": str(root / "harness"),
                   "VINIPER_UI_ASSET_VERSION": f"fixture-{time.time_ns()}",
                   "VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK": "0",
                   "VINIPER_HARNESS_WORKDIR": str(project),
                   "CLAUDE_CONFIG_DIR": str(root / "claude"), "NO_PROXY": "127.0.0.1,localhost"})
if not options.staged_ui:
    os.environ["VINIPER_DEMO_FIXTURE"] = "pending-tool"
original_connect = socket.socket.connect
def loopback_only(self, address):
    if self.family in {socket.AF_INET, socket.AF_INET6} and address[0] not in {"127.0.0.1", "::1", "localhost"}:
        raise RuntimeError("Offline Harness fixture rejected an external connection")
    return original_connect(self, address)
socket.socket.connect = loopback_only
sys.path.insert(0, str(ui_root))
import server
import uvicorn
host = uvicorn.Server(uvicorn.Config(server.app, log_level="warning"))
if options.staged_ui:
    def stop_on_eof():
        sys.stdin.buffer.read()
        host.should_exit = True
    threading.Thread(target=stop_on_eof, daemon=True).start()
listener.listen()
print(json.dumps({"fixture": "explicit-harness-demo", "port": port,
                  "workspace": str(project), "external_model_calls": 0}), flush=True)
try:
    host.run(sockets=[listener])
finally:
    listener.close()
