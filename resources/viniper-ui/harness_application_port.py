"""Host-owned Application Port for the native Viniper page.

The renderer never calls this module.  A single long-lived Node bridge owns
the copied Harness application and its SQLite-backed session/event state.
Native session IDs are mapped to durable Harness session IDs, so restarting
the Python host does not silently create a new conversation.
"""

from __future__ import annotations

import asyncio
import base64
import copy
import json
import os
import re
import shutil
import sys
import uuid
from collections import deque
from collections.abc import AsyncIterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit


_PROXY_ENV_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY")
_LOOPBACK_NO_PROXY = ("localhost", "127.0.0.1", "::1")
# The model is aborted immediately; its terminal acknowledgement also includes
# tool cleanup and the durable run ledger, which can exceed five seconds.
_RUN_STOP_TIMEOUT_SECONDS = 30.0


def harness_storage_parent(application_dir: Path | None = None, legacy_dir: Path | None = None) -> Path:
    """Resolve the host's storage parent, keeping existing standalone installations readable."""
    for name in ("VINIPER_HARNESS_DATA_ROOT", "VINIPER_UI_DATA_DIR"):
        configured = os.environ.get(name, "").strip()
        if configured:
            return Path(configured).expanduser().resolve()
    legacy_dir = legacy_dir or Path(__file__).with_name("data")
    if application_dir is None:
        return legacy_dir.resolve()
    previous = legacy_dir / "harness-runtime"
    if previous.is_dir() and any(previous.iterdir()):
        return legacy_dir.resolve()
    return application_dir.expanduser().resolve()


def _directory_generation(path: Path) -> tuple[int, int] | None:
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return info.st_dev, info.st_ino


async def _checkout_runtime_replaced(directory: Path, previous: tuple[int, int] | None) -> bool:
    """A source build publishes complete directories. Only retry after observing a new one."""
    checkout = directory.parent.parent.parent
    deadline = asyncio.get_running_loop().time() + 5
    while True:
        current = _directory_generation(directory)
        if current is not None:
            return current != previous
        # A clean, unbuilt checkout has neither public build output.
        if previous is None and not (checkout / "dist").is_dir():
            return False
        if asyncio.get_running_loop().time() >= deadline:
            return False
        await asyncio.sleep(0.05)


def _merge_no_proxy_values(*values: object) -> str:
    """Preserve caller/system bypass entries and always keep host loopback local."""

    merged: list[str] = []
    for raw in values:
        for token in str(raw or "").replace(";", ",").split(","):
            value = token.strip()
            if value and value != "<local>" and value not in merged:
                merged.append(value)
    for value in _LOOPBACK_NO_PROXY:
        if value not in merged:
            merged.append(value)
    return ",".join(merged)


def _normalize_proxy_url(value: object) -> str | None:
    """Return a safe HTTP(S) proxy URL or ``None`` for a malformed value.

    The value is passed only to the host-owned bridge environment.  It is
    never logged or returned in an evidence payload, and credentials (if a
    user explicitly configured them) remain inside the child environment.
    """

    raw = str(value or "").strip()
    if not raw or any(ord(character) < 0x20 for character in raw):
        return None
    candidate = raw if "://" in raw else f"http://{raw}"
    try:
        parsed = urlsplit(candidate)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        return None
    if parsed.scheme.lower() not in {"http", "https"} or not hostname or port is None:
        return None
    if not 1 <= port <= 65535 or parsed.query or parsed.fragment:
        return None
    return parsed.geturl()


def _read_windows_system_proxy() -> dict[str, str]:
    """Read the current user's WinINET proxy without invoking a network call.

    WinHTTP and WinINET are separate stores.  The packaged desktop process
    needs the user's WinINET route when no explicit proxy environment exists,
    while PAC-only or malformed values remain disabled rather than guessed.
    """

    if os.name != "nt":
        return {}
    try:
        import winreg

        key_path = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings"
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key_path) as key:
            enabled = winreg.QueryValueEx(key, "ProxyEnable")[0]
            server = winreg.QueryValueEx(key, "ProxyServer")[0]
            override = winreg.QueryValueEx(key, "ProxyOverride")[0]
    except (ImportError, OSError, TypeError, ValueError):
        return {}
    try:
        if not bool(int(enabled)):
            return {}
    except (TypeError, ValueError):
        return {}
    raw_server = str(server or "").strip()
    if not raw_server:
        return {}

    parsed: dict[str, str] = {}
    for entry in raw_server.split(";"):
        item = entry.strip()
        if not item:
            continue
        if "=" in item:
            scheme, address = item.split("=", 1)
            scheme = scheme.strip().lower()
        else:
            scheme, address = "default", item
        proxy = _normalize_proxy_url(address)
        if proxy is not None and scheme in {"default", "http", "https"}:
            parsed[scheme] = proxy
    http_proxy = parsed.get("http") or parsed.get("default") or parsed.get("https")
    https_proxy = parsed.get("https") or parsed.get("default") or parsed.get("http")
    if not http_proxy and not https_proxy:
        return {}

    return {
        "HTTP_PROXY": http_proxy or https_proxy or "",
        "HTTPS_PROXY": https_proxy or http_proxy or "",
        "ALL_PROXY": parsed.get("default") or https_proxy or http_proxy or "",
        "NO_PROXY": _merge_no_proxy_values(override),
    }


class HarnessTerminalTimeoutError(TimeoutError):
    """Raised when an owned Harness run stops reporting activity."""

    code = "terminal-timeout"

    def __init__(self, timeout_seconds: float, *, first_response: bool = False) -> None:
        self.timeout_seconds = max(0.0, float(timeout_seconds))
        self.first_response = first_response
        super().__init__(f"本地模型等待首个输出超过 {self.timeout_seconds:g} 秒，本轮已停止。" if first_response
                         else f"Harness run stopped reporting activity ({self.timeout_seconds:g}s idle deadline)")


async def await_run_queue_message(
    queue: asyncio.Queue[dict[str, Any]],
    timeout_seconds: float,
    on_timeout: Any,
) -> dict[str, Any]:
    """Wait for one run envelope and cancel the owned run on deadline.

    Keeping this small helper at the Application Port seam gives the host a
    deterministic bound even when the Node bridge/provider stalls.  The
    callback is deliberately host-owned so cancellation cannot be faked by
    renderer state or by clearing a queue.
    """

    try:
        return await asyncio.wait_for(queue.get(), timeout=max(0.001, float(timeout_seconds)))
    except asyncio.TimeoutError as error:
        await on_timeout()
        raise HarnessTerminalTimeoutError(timeout_seconds) from error


def _terminal_timeout_seconds() -> float:
    """Resolve the run's inactivity deadline; total task duration is unbounded."""

    raw_value = os.environ.get("VINIPER_HARNESS_TERMINAL_TIMEOUT_SECONDS", "90")
    try:
        value = float(raw_value)
    except (TypeError, ValueError):
        value = 90.0
    if value <= 0:
        value = 90.0
    return min(value, 900.0)


def _track_pending_user_input(pending: dict[str, dict[str, Any]], event: dict[str, Any]) -> None:
    """Track explicit user decisions, not internal locks or automatic tools."""
    payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
    event_type = str(event.get("type") or "")
    aliases = {str(payload.get(key) or "") for key in ("id", "activityId", "callId", "request_id", "requestId")}
    aliases.discard("")
    if event_type in {"interaction.resolved", "question.resolved", "user.input.resolved"}:
        for key, record in tuple(pending.items()):
            if aliases.intersection(record["aliases"]):
                pending.pop(key, None)
        return
    if event_type not in {"interaction.requested", "question.requested", "user.input.requested", "tool.requested"}:
        return
    status = str(payload.get("status") or "waiting")
    if status not in {"waiting", "pending", "waiting_input", "running"}:
        return
    tool_input = payload.get("input") if isinstance(payload.get("input"), dict) else {}
    tool_name = str(payload.get("toolName") or payload.get("tool_name") or "").replace("_", "").casefold()
    question = (
        event_type in {"question.requested", "user.input.requested"}
        or str(payload.get("kind") or "") in {"question", "questions", "request_user_input"}
        or tool_name in {"askuserquestion", "requestuserinput", "questions"}
        or bool(payload.get("questions") or tool_input.get("questions"))
    )
    permission = event_type == "interaction.requested" and _is_permission_interaction(payload)
    if not aliases or not (permission or question):
        return
    call_id = str(payload.get("callId") or payload.get("request_id") or payload.get("requestId") or payload.get("id") or "")
    pending[call_id] = {
        "aliases": aliases,
        "call_id": call_id,
        "session_id": str(event.get("sessionId") or payload.get("sessionId") or ""),
        "permission": permission and not question,
    }


def _runtime_event_to_provider_event(event: dict[str, Any]) -> dict[str, Any] | None:
    event_type = str(event.get("type") or "")
    payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
    engine_id = str(event.get("engineId") or payload.get("engineId") or "")
    if engine_id and engine_id != "viniper":
        return None
    run_id = str(payload.get("runId") or payload.get("run_id") or "")
    if event_type == "provider.request.started":
        return {"type": "working_status", "phase": "image" if payload.get("phase") == "local-image" else "context", "content": "正在读取图片，等待模型输出…" if payload.get("phase") == "local-image" else "正在处理本轮上下文，等待首个输出…"}
    if event_type == "steering.updated":
        return {"type": "steering", "receipt": payload.get("receipt", {}),
                "start_new_message": bool(payload.get("startNewMessage"))}
    if event_type == "provider.activity":
        count = max(0, int(payload.get("receivedCharacters") or 0))
        label = "正在检查图片 · 已生成" if payload.get("phase") == "image-output" else "正在准备操作内容 · 已接收"
        return {"type": "working_status", "phase": "image" if payload.get("phase") == "image-output" else "tool-input", "content": f"{label} {count:,} 字符"}
    if event_type == "context.budget":
        return {"type": "context_budget", "input_tokens": payload.get("inputCount"),
                "context_tokens": payload.get("windowSize", 0), "output_reserved": payload.get("outputReserved", 0)}
    if event_type == "context.compacted":
        return {"type": "context_compacted", "run_id": run_id,
                "content": f"上下文已整理：输入 {payload.get('inputBefore', 0)} → {payload.get('inputAfter', 0)} token，预留 {payload.get('outputReserved', 0)} 输出。原始会话保留。"}
    if event_type == "plan.updated":
        plan = payload.get("plan") if isinstance(payload.get("plan"), dict) else {}
        raw_steps = plan.get("steps") if isinstance(plan.get("steps"), list) else []
        steps = [
            {
                "id": str(step.get("id") or f"step-{index + 1}"),
                "title": str(step.get("title") or step.get("step") or f"步骤 {index + 1}"),
                "status": str(step.get("status") or "pending"),
            }
            for index, step in enumerate(raw_steps)
            if isinstance(step, dict)
        ]
        active = next((index + 1 for index, step in enumerate(steps) if step["status"] == "in_progress"), 0)
        completed = sum(1 for step in steps if step["status"] == "completed")
        return {
            "type": "plan",
            "session_id": str(event.get("sessionId") or payload.get("sessionId") or ""),
            "run_id": run_id,
            "explanation": str(plan.get("explanation") or ""),
            "steps": steps,
            "current": active or min(completed + 1, len(steps)),
            "total": len(steps),
        }
    if event_type == "turn.diff.updated":
        diff = payload.get("diff") if isinstance(payload.get("diff"), dict) else {}
        return {
            "type": "turn_diff",
            "turn_diff": diff,
            "run_id": run_id,
            "turn_id": str(event.get("turnId") or run_id),
        }
    if event_type == "turn.usage.updated":
        usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
        source = str(payload.get("source") or usage.get("source") or "estimated")
        projected_usage = {
            "input_tokens": max(0, int(usage.get("input") or usage.get("input_tokens") or 0)),
            "output_tokens": max(0, int(usage.get("output") or usage.get("output_tokens") or 0)),
            "cache_read_input_tokens": max(0, int(usage.get("cacheHitInput") or usage.get("cache_read_input_tokens") or 0)),
            "cache_creation_input_tokens": max(0, int(usage.get("cacheWriteInput") or usage.get("cache_creation_input_tokens") or 0)),
            "total_tokens": max(0, int(usage.get("total") or usage.get("total_tokens") or 0)),
            "source": "provider" if source == "provider" else "estimated",
        }
        # Canonical input already includes cached input. The desktop counters
        # use disjoint input/read/write buckets, so project it only once.
        if "input" in usage:
            projected_usage["input_tokens"] = max(0, projected_usage["input_tokens"]
                - projected_usage["cache_read_input_tokens"] - projected_usage["cache_creation_input_tokens"])
        return {
            "type": "turn_usage",
            "turn_usage": projected_usage,
            "source": projected_usage["source"],
            "run_id": run_id,
            "turn_id": str(event.get("turnId") or run_id),
        }
    if event_type == "thinking.started":
        return {
            "type": "content_block_start",
            "content_block": {"type": "thinking"},
            "activity_id": str(payload.get("id") or ""),
        }
    if event_type in {"thinking.delta", "reasoning.delta"}:
        return {
            "type": "content_block_delta",
            "delta": {"type": "thinking_delta", "thinking": str(payload.get("text") or "")},
            "activity_id": str(payload.get("activityId") or payload.get("id") or ""),
        }
    if event_type in {"thinking.completed", "reasoning.completed"}:
        return {
            "type": "thinking_complete",
            "activity_id": str(payload.get("activityId") or payload.get("id") or ""),
        }
    if event_type in {"message.delta", "text.delta"}:
        return {"type": "text", "content": str(payload.get("text") or "")}
    if event_type == "tool.requested":
        return {
            "type": "tool_start",
            "read_only": payload.get("readOnly") is True,
            "tool_name": str(payload.get("toolName") or ""),
            "call_id": str(payload.get("callId") or payload.get("id") or ""),
            "content": str(payload.get("title") or payload.get("detail") or ""),
            "status": str(payload.get("status") or "running"),
            "input": payload.get("input") if isinstance(payload.get("input"), dict) else {},
            "run_id": run_id,
        }
    if event_type == "interaction.requested":
        status = str(payload.get("status") or "waiting")
        if _is_permission_interaction(payload):
            # Plan-mode policy rejections are terminal policy outcomes, not a
            # pending approval; keep the existing permission contract only
            # for actual policy interactions.
            # Only the Harness permission-policy request/rejection is exposed
            # through the permission channel.  Other runtime interactions
            # (tool-loop limits, resource waits, lifecycle failures) must not
            # become a misleading permission card in the renderer.
            if status in {"failed", "rejected"}:
                return {
                    "type": "permission_resolved",
                    "call_id": str(payload.get("callId") or payload.get("id") or ""),
                    "decision": "reject",
                    "content": str(payload.get("detail") or "工具已安全拒绝"),
                    "status": status,
                    "run_id": run_id,
                }
            return {
                "type": "permission_request",
                "call_id": str(payload.get("callId") or payload.get("id") or ""),
                "tool_name": str(payload.get("toolName") or ""),
                "content": str(payload.get("detail") or payload.get("title") or "需要权限"),
                "status": "waiting",
                "run_id": run_id,
                "session_id": str(event.get("sessionId") or payload.get("sessionId") or ""),
                "owner": "viniper",
            }
        if status in {"failed", "rejected"} or str(payload.get("kind") or "") == "error":
            return {
                "type": "runtime_error",
                "content": str(payload.get("detail") or payload.get("title") or "Harness AgentRuntime interaction failed"),
                "status": status,
                "run_id": run_id,
            }
        return None
    if event_type == "interaction.resolved":
        if not _is_permission_resolution(payload):
            return None
        return {
            "type": "permission_resolved",
            "call_id": str(payload.get("callId") or payload.get("id") or ""),
            "decision": str(payload.get("decision") or "reject"),
            "content": str(payload.get("detail") or "权限已处理"),
            "run_id": run_id,
        }
    if event_type in {"tool.completed", "tool.failed", "tool.cancelled"}:
        content = str(payload.get("result") or payload.get("detail") or "")
        reason = str(payload.get("reason") or "")
        if not reason and event_type == "tool.failed" and "review-risk-rejected" in content:
            reason = "review-risk-rejected"
        projected = {
            "type": "tool_result",
            "tool_name": str(payload.get("toolName") or ""),
            "call_id": str(payload.get("callId") or payload.get("activityId") or ""),
            "content": content,
            "status": "success" if event_type == "tool.completed" else "cancelled" if event_type == "tool.cancelled" else "error",
            "run_id": run_id,
        }
        presentation = payload.get("presentation")
        if isinstance(presentation, dict) and presentation.get("kind") in {"terminal-run", "terminal-output", "document-results"}:
            projected["presentation"] = copy.deepcopy(presentation)
        if reason:
            projected["reason"] = reason
            projected["detail"] = str(payload.get("detail") or content)
        return projected
    if event_type in {"run.failed", "run.cancelled"}:
        return {
            "type": "runtime_error" if event_type == "run.failed" else "runtime_cancelled",
            "content": str(payload.get("activity", {}).get("detail") or payload.get("message") or event_type),
            "run_id": run_id,
        }
    if event_type == "run.listener-failed" and payload.get("stage") == "automatic-memory":
        return {
            "type": "runtime_warning",
            "code": "automatic_memory_failed",
            "content": "自动记忆保存失败，本次回答和文件结果已保留。",
            "run_id": run_id,
        }
    if event_type == "runtime.error":
        error = payload.get("error") if isinstance(payload.get("error"), dict) else payload
        return {
            "type": "runtime_error",
            "content": str(error.get("message") or error.get("detail") or "Harness AgentRuntime failed"),
            "code": str(error.get("code") or "runtime_error"),
            "phase": str(error.get("phase") or payload.get("phase") or "runtime"),
            "cause": str(error.get("cause") or ""),
            "retry_after": error.get("retryAfter"),
            "retryable": bool(error.get("retryable", False)),
            "side_effect_committed": bool(error.get("sideEffectCommitted", False)),
            "run_id": run_id,
        }
    if event_type == "interrupt.acknowledged":
        return {
            "type": "interrupt_acknowledged",
            "run_id": run_id,
            "status": str(payload.get("status") or "acknowledged"),
            "requested_at": payload.get("requestedAt"),
            "acknowledged_at": payload.get("acknowledgedAt") or event.get("timestamp"),
        }
    if event_type == "run.completed":
        return {"type": "message_stop"}
    return None


def _runtime_usage_to_provider_event(message: dict[str, Any]) -> dict[str, Any] | None:
    """Project the bridge's host-owned TokenLedger snapshot without raw telemetry."""
    usage = message.get("usage") if isinstance(message.get("usage"), dict) else {}
    if not usage:
        return None
    source = "provider" if str(message.get("source") or usage.get("source")) == "provider" else "estimated"
    projected = dict(usage)
    projected["source"] = source
    return {
        "type": "turn_usage",
        "turn_usage": projected,
        "source": source,
        "run_id": str(message.get("run_id") or ""),
        "session_id": str(message.get("session_id") or ""),
    }


def _is_permission_interaction(payload: dict[str, Any]) -> bool:
    """Recognize only the Harness permission-policy interaction seam."""
    if payload.get("permission") is True or payload.get("permissionRequest") is True:
        return True
    title = str(payload.get("title") or "")
    return title in {"等待工具权限", "工具已安全拒绝"}


def _is_permission_resolution(payload: dict[str, Any]) -> bool:
    """Resource-lock and other internal resolutions have no tool identity."""
    return bool(payload.get("callId") or payload.get("toolName") or payload.get("permission") is True)


@dataclass
class _ControlRequest:
    owner: asyncio.subprocess.Process
    reply: asyncio.Future
    body: bytearray = field(default_factory=bytearray)

    def receive(self, message: dict) -> None:
        if self.reply.done():
            return
        if message["type"] == "control.response":
            self.reply.set_result(message)
            return
        try:
            if message["offset"] != len(self.body):
                raise ValueError("out-of-order chunk")
            self.body.extend(base64.b64decode(message["content"], validate=True))
            if not message["final"]:
                return
            restored = json.loads(self.body)
            if (not isinstance(restored, dict) or restored.get("type") != "control.response"
                    or restored.get("request_id") != message.get("request_id")):
                raise ValueError("unexpected reply identity")
            self.reply.set_result(restored)
        except (KeyError, TypeError, ValueError, RecursionError):
            self.reply.set_exception(RuntimeError("Harness 分段控制回执无效。"))


class HarnessApplicationPort:
    """Stable host boundary for the copied Harness AgentRuntime."""

    contract_id = "harness-application-port.v2"

    def __init__(self, runtime_script: Path | None = None, runtime_data_root: Path | None = None,
                 *, project_private_roots: tuple[Path, ...] = ()) -> None:
        self._project_private_roots = tuple(str(root.resolve()) for root in project_private_roots)
        self.runtime_script = (runtime_script or Path(__file__).with_name("harness_runtime_bridge.js")).resolve()
        configured_root = runtime_data_root or harness_storage_parent()
        self.runtime_data_root = Path(configured_root).expanduser().resolve() / "harness-runtime"
        self._bridge_process: asyncio.subprocess.Process | None = None
        self._bridge_reader_task: asyncio.Task[None] | None = None
        self._bridge_stderr_task: asyncio.Task[None] | None = None
        self._bridge_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._run_queues: dict[str, asyncio.Queue[dict[str, Any]]] = {}
        self._bridge_lock = asyncio.Lock()
        self._control_lock = asyncio.Lock()
        self._control_operation_lock = asyncio.Lock()
        self._control_waiters: dict[str, _ControlRequest] = {}
        self._active_runs: dict[str, asyncio.subprocess.Process] = {}
        self._run_stopped: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._stderr_tail: deque[str] = deque(maxlen=100)

    def recent_stderr(self) -> list[str]:
        """Host-only bounded stderr ring buffer for bridge diagnostics."""
        return list(self._stderr_tail)

    def active_run(self, session_id: str) -> bool:
        process = self._active_runs.get(str(session_id))
        return process is not None and process.returncode is None

    @staticmethod
    def _child_environment(
        *,
        environ: dict[str, str] | None = None,
        system_proxy: dict[str, str] | None = None,
        platform: str | None = None,
    ) -> dict[str, str]:
        allowed = {
            "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP",
            "HOME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "USER", "LOGNAME",
            "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
            "VINIPER_DEMO_FIXTURE", "VINIPER_HARNESS_ALLOW_EXTERNAL_NETWORK",
            "VINIPER_HARNESS_REVIEW_PROVIDER_LIMIT", "VINIPER_UI_PORT",
            "VINIPER_LOCAL_AGENT_PROFILE",
            "VINIPER_LOCAL_SSE_CAPTURE_DIRECTORY", "VINIPER_LOCAL_SSE_CAPTURE_PREFIX",
            "VINIPER_MATH_HANDOUT_HELPER", "VINIPER_PDF_INSPECT_HELPER",
            "NODE_USE_ENV_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        }
        source = os.environ if environ is None else environ
        normalized = {str(key).upper(): str(value) for key, value in source.items()}
        env = {key: normalized[key] for key in allowed if key in normalized}
        explicit_proxy = any(normalized.get(key) for key in _PROXY_ENV_KEYS)
        if explicit_proxy:
            env["NO_PROXY"] = _merge_no_proxy_values(normalized.get("NO_PROXY", ""))
            env["NODE_USE_ENV_PROXY"] = "1"
            return env
        if (platform or os.name) != "nt":
            return env

        fallback = system_proxy if system_proxy is not None else _read_windows_system_proxy()
        fallback_normalized = {str(key).upper(): str(value) for key, value in fallback.items()}
        fallback_proxies = {
            key: _normalize_proxy_url(fallback_normalized.get(key))
            for key in _PROXY_ENV_KEYS
        }
        if not fallback_proxies["ALL_PROXY"]:
            fallback_proxies["ALL_PROXY"] = fallback_proxies["HTTPS_PROXY"] or fallback_proxies["HTTP_PROXY"]
        if not any(fallback_proxies.values()):
            return env
        for key, value in fallback_proxies.items():
            if value:
                env[key] = value
        env["NO_PROXY"] = _merge_no_proxy_values(
            normalized.get("NO_PROXY", ""),
            fallback_normalized.get("NO_PROXY", ""),
        )
        env["NODE_USE_ENV_PROXY"] = "1"
        return env

    def _environment(self) -> dict[str, str]:
        env = self._child_environment()
        env["VINIPER_HARNESS_PROJECT_PRIVATE_ROOTS"] = json.dumps(self._project_private_roots)
        env["VINIPER_HARNESS_PYTHON"] = sys.executable
        env["VINIPER_HARNESS_DATA_ROOT"] = str(self.runtime_data_root)
        # The copied Harness package owns plugins/ and skills/ below the
        # harness-runtime directory. Pointing at viniper-ui made discovery
        # silently return an empty catalog in packaged/formal launches.
        env["VINIPER_HARNESS_ASSETS_ROOT"] = str(self.runtime_script.parent / "harness-runtime")
        configured_workdir = os.environ.get("VINIPER_UI_DEFAULT_WORKSPACE_ROOT", "")
        workdir = Path(configured_workdir).expanduser() if configured_workdir else Path.home()
        env["VINIPER_HARNESS_WORKDIR"] = str(workdir if workdir.is_dir() else Path.home())
        return env

    async def _read_stdout(self, process: asyncio.subprocess.Process, bridge_queue: asyncio.Queue[dict[str, Any]] | None = None) -> None:
        assert process.stdout is not None
        owned_queue = bridge_queue if bridge_queue is not None else self._bridge_queue
        try:
            async for raw_line in process.stdout:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    message = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(message, dict):
                    if message.get("type") in {"control.response", "control.chunk"}:
                        request_id = str(message.get("request_id") or "")
                        request = self._control_waiters.get(request_id)
                        if request is not None and request.owner is process:
                            request.receive(message)
                        # A late reply to a timed-out request is not a startup
                        # envelope and must not poison the next bridge launch.
                        continue
                    native_session_id = str(message.get("native_session_id") or "")
                    run_queue = self._run_queues.get(native_session_id)
                    if native_session_id:
                        if run_queue is not None and self._active_runs.get(native_session_id) is process:
                            if message.get("type") in {"runtime.completed", "runtime.failed"}:
                                stopped = self._run_stopped.get(native_session_id)
                                if stopped is not None and not stopped.done():
                                    stopped.set_result(message)
                            run_queue.put_nowait(message)
                        continue
                    owned_queue.put_nowait(message)
        except (OSError, ValueError):
            # Transport/framing failure follows the same owner-visible path
            # as EOF; never leave an unobserved reader task exception.
            pass
        finally:
            failure = {"type": "bridge.failed", "code": "bridge_closed", "message": "Harness bridge output closed; the owned request stopped."}
            owned_queue.put_nowait(failure)
            for request in tuple(self._control_waiters.values()):
                if request.owner is process and not request.reply.done():
                    request.reply.set_exception(RuntimeError(failure["message"]))
            for session_id, queue in tuple(self._run_queues.items()):
                if self._active_runs.get(session_id) is process:
                    stopped = self._run_stopped.get(session_id)
                    if stopped is not None and not stopped.done():
                        stopped.set_result(failure)
                    queue.put_nowait({**failure, "native_session_id": session_id})

    async def _drain_stderr(self, process: asyncio.subprocess.Process) -> None:
        if process.stderr is None:
            return
        secret_pattern = re.compile(r"(?i)(?:sk-[A-Za-z0-9_-]{12,}|bearer\s+\S+|api[-_]?key\s*[:=]\s*\S+|secret\s*[:=]\s*\S+)")
        try:
            async for raw_line in process.stderr:
                # Node/Electron diagnostics stay owned by the host and are not
                # copied into renderer logs or report artifacts.
                text = raw_line.decode("utf-8", errors="replace").strip()
                if text:
                    self._stderr_tail.append(secret_pattern.sub("[REDACTED]", text)[:400])
        except (OSError, ValueError):
            pass

    async def _ensure_bridge(self) -> None:
        async with self._bridge_lock:
            if self._bridge_process is not None and self._bridge_process.returncode is None and self._bridge_reader_task is not None and not self._bridge_reader_task.done():
                return
            await self._terminate_bridge()
            node = shutil.which("node")
            if not node:
                raise RuntimeError("Harness AgentRuntime requires Node.js")
            if not self.runtime_script.is_file():
                raise RuntimeError(f"Harness AgentRuntime bridge missing: {self.runtime_script}")
            self.runtime_data_root.mkdir(parents=True, exist_ok=True)
            directory = self.runtime_script.parent / "harness-runtime"
            checkout = directory.parent.parent.parent
            source_bridge = (self.runtime_script == checkout / "resources/viniper-ui/harness_runtime_bridge.js"
                             and (checkout / "scripts/build.mjs").is_file())
            generation = _directory_generation(directory) if source_bridge else None
            for attempt in range(2):
                ready = await self._start_bridge(node)
                if ready.get("type") == "bridge.ready":
                    return
                await self._terminate_bridge()
                if (attempt or not source_bridge or ready.get("code") != "bridge_closed"
                        or not await _checkout_runtime_replaced(directory, generation)):
                    raise RuntimeError(str(ready.get("message") or "Harness bridge failed to initialize"))

    async def _start_bridge(self, node: str) -> dict[str, Any]:
        process = await asyncio.create_subprocess_exec(
            node,
            str(self.runtime_script),
            cwd=str(self.runtime_script.parent),
            env=self._environment(),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            # Capability snapshots are host-owned JSON projections.  A
            # long-lived install can legitimately exceed asyncio's
            # 64-KiB readline limit; keep the stream framing intact
            # without falling back to renderer-side state or truncation.
            limit=8 * 1024 * 1024,
        )
        self._bridge_process = process
        self._bridge_queue = asyncio.Queue()
        self._bridge_reader_task = asyncio.create_task(self._read_stdout(process, self._bridge_queue))
        self._bridge_stderr_task = asyncio.create_task(self._drain_stderr(process))
        try:
            return await asyncio.wait_for(self._bridge_queue.get(), timeout=30.0)
        except BaseException:
            await self._terminate_bridge()
            raise

    async def _send(self, message: dict[str, Any]) -> None:
        process = self._bridge_process
        if process is None or process.returncode is not None or process.stdin is None:
            raise RuntimeError("Harness bridge is not running")
        process.stdin.write((json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8"))
        await process.stdin.drain()

    async def _terminate_bridge(self) -> None:
        process = self._bridge_process
        if process is None:
            return
        if process.stdin is not None and not process.stdin.is_closing():
            process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), timeout=4.0)
        except asyncio.TimeoutError:
            process.terminate()
            try:
                await asyncio.wait_for(process.wait(), timeout=2.0)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()
        if self._bridge_process is process:
            self._bridge_process = None

    async def shutdown(self) -> None:
        await self._terminate_bridge()
        for task in (self._bridge_reader_task, self._bridge_stderr_task):
            if task is not None and not task.done():
                task.cancel()
        await asyncio.gather(*(task for task in (self._bridge_reader_task, self._bridge_stderr_task) if task is not None), return_exceptions=True)
        self._bridge_reader_task = None
        self._bridge_stderr_task = None

    async def control(self, operation: str, **payload: Any) -> dict[str, Any]:
        """Invoke a non-renderer Harness Application Port operation."""
        concurrent_controls = {
            "turn.workspace-policy", "run.steer", "goals.load", "goals.save", "plugins.snapshot",
            "scheduler.prepare", "scheduler.create", "scheduler.delete", "scheduler.toggle",
            "scheduler.defer", "scheduler.update", "scheduler.snapshot", "scheduler.claim", "scheduler.record",
            "permission.resolve", "collaboration.snapshot", "collaboration.delegate", "collaboration.wait",
            "diagnostics.export", "capabilities.snapshot",
            "sessions.ensure", "sessions.snapshot", "sessions.delete",
            "sessions.prepare-delete", "sessions.abort-delete", "sessions.commit-delete",
            "harness.snapshot", "permissions.snapshot",
        }
        if operation not in concurrent_controls and any(self.active_run(session_id) for session_id in tuple(self._active_runs)):
            raise RuntimeError("Harness control operations are unavailable while a run owns the Application Port")
        if operation in concurrent_controls:
            return await self._request_control(operation, payload)
        # Configuration and other exclusive management mutations retain their
        # serial semantics; interactive controls must be able to pass them.
        async with self._control_operation_lock:
            return await self._request_control(operation, payload)

    async def _request_control(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        await self._ensure_bridge()
        request_id = str(uuid.uuid4())
        loop = asyncio.get_running_loop()
        waiter: asyncio.Future[dict[str, Any]] = loop.create_future()
        request = _ControlRequest(self._bridge_process, waiter)
        self._control_waiters[request_id] = request
        try:
            # Serialize writes only. Waiting for a collaboration result must
            # leave the channel free for its matching permission/cancel reply.
            async with self._control_lock:
                if self._bridge_process is not request.owner:
                    raise RuntimeError("Harness bridge changed before the control request was sent")
                await self._send({**payload, "op": str(operation), "request_id": request_id, "response_chunks": True})
            message = await asyncio.wait_for(waiter, timeout=20.0)
        finally:
            self._control_waiters.pop(request_id, None)
            if not waiter.done():
                waiter.cancel()
            elif not waiter.cancelled():
                waiter.exception()
        if not message.get("ok"):
            raise RuntimeError(str(message.get("error") or "Harness control operation failed"))
        data = message.get("data")
        return data if isinstance(data, dict) else {}

    async def session_snapshot(self, *, metadata_only: bool = False, session_ids: list[str] | None = None) -> dict[str, Any]:
        """Return redacted session headers or the selected retired conversations."""
        options = {"metadata_only": True} if metadata_only else {}
        if session_ids is not None:
            options["session_ids"] = session_ids
        return await self.control("sessions.snapshot", **options)

    async def prepare_session_deletion(self, native_session_id: str, ticket: str) -> dict[str, str]:
        reply = await self.control("sessions.prepare-delete", native_session_id=str(native_session_id), deletion_id=ticket)
        if reply.get("ticket") != ticket or not isinstance(reply.get("owner"), str):
            raise RuntimeError("Harness 未确认删除归属。")
        return {"ticket":ticket, "owner":reply["owner"]}

    async def abort_session_deletion(self, native_session_id: str, ticket: str) -> None:
        await self.control("sessions.abort-delete", native_session_id=str(native_session_id), deletion_id=ticket)

    async def delete_session(self, native_session_id: str, receipt: dict[str, str] | None = None) -> dict[str, Any]:
        if receipt is None:
            return await self.control("sessions.delete", native_session_id=str(native_session_id))
        reply = await self.control("sessions.commit-delete", native_session_id=str(native_session_id),
                                   deletion_id=receipt["ticket"], expected_owner=receipt["owner"])
        if reply.get("native_session_id") != str(native_session_id) or reply.get("receipt") != receipt:
            raise RuntimeError("Harness 未确认原会话的删除回执。")
        return reply

    async def cleanup_session_artifacts(self, native_session_id: str, run_ids: list[str] | None = None) -> dict[str, Any]:
        """Remove run-owned workspace/artifact/memory rows through the Harness owner."""
        return await self.control(
            "harness.operation",
            target="session.cleanup-artifacts",
            args={"native_session_id": str(native_session_id), "run_ids": [str(value) for value in (run_ids or [])]},
            native_session_id=str(native_session_id),
        )

    async def needs_workspace_snapshot(self, user_text: str, document_context: str, planning: bool) -> bool:
        result = await self.control("turn.workspace-policy", user_text=user_text, document_context=document_context, planning=planning)
        return result.get("needs_snapshot") is not False

    async def permissions_snapshot(self) -> dict[str, Any]:
        """Return pending host-owned approvals without exposing credentials."""
        return await self.control("permissions.snapshot")

    async def resolve_permission(self, session_id: str, run_id: str, call_id: str, decision: str) -> dict[str, Any]:
        return await self.control(
            "permission.resolve",
            session_id=str(session_id),
            run_id=str(run_id),
            call_id=str(call_id),
            decision=decision if decision in {"allow-once", "allow-always"} else "reject",
        )

    async def _cancel_owned_process(self, process: asyncio.subprocess.Process, session_id: str = "") -> None:
        if process is not self._bridge_process or process.returncode is not None:
            return
        try:
            await self._send({"op": "cancel", "native_session_id": str(session_id)})
        except (BrokenPipeError, ConnectionError, RuntimeError):
            # A run cancellation never owns the shared bridge process. Other
            # sessions must not be terminated because this channel is closing.
            pass

    async def stream(
        self,
        *,
        session_id: str,
        prompt: str,
        model: str,
        workdir: str,
        permission_mode: str = "auto",
        provider_id: str | None = None,
        base_url: str = "",
        host_secret_value: str = "",
        agent: str = "viniper",
        memory_enabled: bool = True,
        reasoning: str | None = None,
        user_text: str | None = None,
        document_context: str | None = None,
        host_instructions: str | None = None,
        planning: bool = False,
        room_transcript: bool = False,
        room_history: list[str] | None = None,
    ) -> AsyncIterable[dict[str, Any]]:
        sid = str(session_id)
        if self.active_run(sid):
            raise RuntimeError("Harness Application Port already owns this session run")
        await self._ensure_bridge()
        if self.active_run(sid):
            raise RuntimeError("Harness Application Port already owns this session run")
        owned_process = self._bridge_process
        run_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._run_queues[sid] = run_queue
        self._active_runs[sid] = self._bridge_process  # type: ignore[assignment]
        stopped: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._run_stopped[sid] = stopped
        selected_provider = str(provider_id or ("demo" if str(model).startswith("demo-") else "deepseek"))
        request = {
            "op": "run",
            "native_session_id": sid,
            "agent": str(agent),
            "prompt": str(prompt),
            "model": str(model),
            "provider_id": selected_provider,
            "base_url": str(base_url or ""),
            "workdir": str(workdir),
            "permission_mode": str(permission_mode),
            "memory_enabled": bool(memory_enabled),
            "reasoning": reasoning,
            "user_text": user_text,
            "document_context": document_context,
            "host_instructions": host_instructions,
            "planning": bool(planning),
            "room_transcript": room_transcript,
            "room_history": room_history,
        }
        # Host-only secret value is sent over stdin and is never emitted back.
        if host_secret_value:
            request["host_secret_value"] = str(host_secret_value)
        loop = asyncio.get_running_loop()
        dedicated_usage = False
        terminal_timeout_seconds = _terminal_timeout_seconds()
        current_timeout_seconds = terminal_timeout_seconds
        waiting_first_response = False
        idle_deadline = loop.time() + terminal_timeout_seconds
        pending_user_inputs: dict[str, dict[str, Any]] = {}
        cancel_sent = False
        stop_waited = False
        submitted = False

        def release_owned_run(_result: object = None) -> None:
            if self._active_runs.get(sid) is owned_process and self._run_queues.get(sid) is run_queue:
                self._active_runs.pop(sid, None)
                self._run_queues.pop(sid, None)
            if self._run_stopped.get(sid) is stopped:
                self._run_stopped.pop(sid, None)

        async def cancel_owned_run() -> None:
            nonlocal cancel_sent, stop_waited
            if stopped.done():
                return
            if not cancel_sent and owned_process is not None and self._active_runs.get(sid) is owned_process:
                cancel_sent = True
                await self._cancel_owned_process(owned_process, sid)
            if submitted and not stop_waited and not stopped.done():
                stop_waited = True
                try:
                    # Sending cancel is only a request. The owned bridge's
                    # terminal envelope follows tool cleanup and its run's
                    # persistence barrier; unrelated sessions keep running.
                    await asyncio.wait_for(asyncio.shield(stopped), timeout=_RUN_STOP_TIMEOUT_SECONDS)
                except asyncio.TimeoutError:
                    # Retain ownership until the reader sees a real terminal
                    # envelope. A retry must not overlap a still-stopping tool.
                    pass

        try:
            await self._send(request)
            submitted = True
            # Runtime activity ids and provider call ids are not guaranteed to
            # be the same. Keep both aliases mapped to one canonical id so the
            # native renderer can merge each request/result pair.
            tool_names: dict[str, str] = {}
            tool_calls: dict[str, str] = {}
            while True:
                remaining_seconds = (
                    min(15.0, terminal_timeout_seconds)
                    if pending_user_inputs
                    else max(0.001, idle_deadline - loop.time())
                )
                try:
                    message = await asyncio.wait_for(run_queue.get(), timeout=remaining_seconds)
                except asyncio.TimeoutError as error:
                    if pending_user_inputs:
                        try:
                            # Waiting for a person has no deadline, but the
                            # owner must still answer a bounded read-only ping.
                            if self._bridge_process is None or self._bridge_process.returncode is not None:
                                raise RuntimeError("Harness bridge exited while waiting for user input")
                            state = await asyncio.wait_for(self.control("permissions.snapshot"), timeout=20.0)
                            approvals = state.get("pending") if isinstance(state.get("pending"), list) else []
                            for key, pending in tuple(pending_user_inputs.items()):
                                if pending["permission"] and not any(
                                    str(item.get("callId") or "") == pending["call_id"]
                                    and str(item.get("sessionId") or "") == pending["session_id"]
                                    for item in approvals if isinstance(item, dict)
                                ):
                                    pending_user_inputs.pop(key, None)
                            idle_deadline = loop.time() + terminal_timeout_seconds
                            continue
                        except (asyncio.TimeoutError, ConnectionError, RuntimeError):
                            pass
                    await cancel_owned_run()
                    raise HarnessTerminalTimeoutError(current_timeout_seconds, first_response=waiting_first_response) from error
                message_type = str(message.get("type") or "")
                native_message_id = str(message.get("native_session_id") or "")
                if native_message_id and native_message_id != sid:
                    continue
                runtime_event = message.get("event") if isinstance(message.get("event"), dict) else {}
                runtime_type = str(runtime_event.get("type") or "")
                payload = runtime_event.get("payload") if isinstance(runtime_event.get("payload"), dict) else {}
                if runtime_type == "provider.request.started" and payload.get("phase") in {"local-prefill", "local-image"}:
                    # Only a real local request start grants a bounded first-
                    # response window. Unrelated metadata cannot extend it.
                    current_timeout_seconds = max(terminal_timeout_seconds, min(float(payload.get("timeoutSeconds") or terminal_timeout_seconds), 300.0))
                    waiting_first_response = True
                    idle_deadline = loop.time() + current_timeout_seconds
                elif not waiting_first_response or runtime_type in {"thinking.delta", "message.delta", "provider.activity", "tool.requested"} or message_type in {"runtime.completed", "runtime.error"}:
                    waiting_first_response = False
                    current_timeout_seconds = terminal_timeout_seconds
                    idle_deadline = loop.time() + terminal_timeout_seconds
                if message_type == "runtime.event" and isinstance(message.get("event"), dict):
                    _track_pending_user_input(pending_user_inputs, runtime_event)
                    yield {"type": "runtime.event", "event": runtime_event}
                    if dedicated_usage and runtime_event.get("type") == "turn.usage.updated":
                        # Keep the raw diagnostic event. The bridge sends its complete usage receipt separately.
                        continue
                    projected = _runtime_event_to_provider_event(runtime_event)
                    if projected is not None:
                        if runtime_event.get("type") == "tool.requested":
                            payload = runtime_event.get("payload") if isinstance(runtime_event.get("payload"), dict) else {}
                            tool_name = str(payload.get("toolName") or "")
                            canonical_call_id = str(payload.get("callId") or payload.get("id") or "")
                            for key in (payload.get("id"), payload.get("callId")):
                                if key:
                                    key_text = str(key)
                                    if canonical_call_id:
                                        tool_calls[key_text] = canonical_call_id
                                    if tool_name:
                                        tool_names[key_text] = tool_name
                        elif projected.get("type") == "tool_result":
                            payload = runtime_event.get("payload") if isinstance(runtime_event.get("payload"), dict) else {}
                            candidates = [
                                projected.get("call_id"),
                                payload.get("activityId"),
                                payload.get("callId"),
                                payload.get("id"),
                            ]
                            direct_name = str(payload.get("toolName") or "")
                            projected["tool_name"] = direct_name or next(
                                (tool_names.get(str(candidate), "") for candidate in candidates if candidate),
                                "",
                            )
                            resolved_call_id = next(
                                (tool_calls.get(str(candidate), "") for candidate in candidates if candidate),
                                "",
                            )
                            if resolved_call_id:
                                projected["call_id"] = resolved_call_id
                        yield {"type": "provider.event", "event": projected}
                    continue
                if message_type in {"runtime.started", "runtime.completed"}:
                    if message_type == "runtime.started":
                        dedicated_usage = message.get("usage_channel") == "runtime.usage"
                    finalization_deadline = None
                    completed = message_type == "runtime.completed"
                    if completed and not stopped.done():
                        stopped.set_result(message)
                    yield {**message, "contract": self.contract_id}
                    if completed:
                        return
                    continue
                if message_type == "runtime.usage":
                    projected_usage = _runtime_usage_to_provider_event(message)
                    if projected_usage is not None:
                        yield {"type": "provider.event", "event": projected_usage}
                    continue
                if message_type in {"runtime.failed", "bridge.failed"}:
                    if not stopped.done():
                        stopped.set_result(message)
                    yield {**message, "contract": self.contract_id}
                    raise RuntimeError(str(message.get("message") or "Harness AgentRuntime failed"))
        except asyncio.CancelledError:
            await cancel_owned_run()
            yield {
                "type": "runtime.cancelled",
                "engine": "harness-runtime",
                "contract": self.contract_id,
                "session_id": sid,
            }
            raise
        finally:
            try:
                if not stopped.done():
                    await cancel_owned_run()
            finally:
                if stopped.done() or not submitted or owned_process is None or owned_process.returncode is not None:
                    release_owned_run()
                else:
                    stopped.add_done_callback(release_owned_run)
