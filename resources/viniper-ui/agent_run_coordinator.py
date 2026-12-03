"""Session-owned Agent run lifecycle and replayable event subscriptions."""

from __future__ import annotations

import asyncio
import copy
import json
import threading
import time
import uuid
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Callable

from atomic_file import write_json


class ActiveRunExists(RuntimeError):
    """Raised when a session already owns an active Agent run."""


class SessionRemovalInProgress(RuntimeError):
    """The session owner is waiting for deletion to finish."""


class AgentRunJournal:
    """Persist only the process identity needed to recover abandoned Agent runs."""

    _FIELDS = {
        "session_id",
        "coordinator_run_id",
        "owner_pid",
        "runtime",
        "session_key",
        "process_identity",
        "runtime_pid",
        "runtime_pgid",
        "host_channel",
        "interaction_kind",
        "interaction_request_id",
        "started_at",
        "updated_at",
    }

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)

    def _load(self) -> dict[str, Any]:
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            payload = {}
        runs = payload.get("runs") if isinstance(payload, dict) else None
        return {"version": 1, "runs": runs if isinstance(runs, dict) else {}}

    def _save(self, payload: dict[str, Any]) -> None:
        write_json(self.path, payload)

    def begin(self, entry: dict[str, Any]) -> dict[str, Any]:
        session_id = str(entry.get("session_id") or "").strip()
        run_id = str(entry.get("coordinator_run_id") or "").strip()
        session_key = str(entry.get("session_key") or "").strip()
        runtime_pgid = int(entry.get("runtime_pgid") or 0)
        if not session_id or not run_id or not session_key or runtime_pgid <= 1:
            raise ValueError("run journal requires session, coordinator run, session key, and process group")
        now = float(entry.get("updated_at") or time.time())
        safe = {key: copy.deepcopy(entry.get(key)) for key in self._FIELDS if key in entry}
        safe.update({
            "session_id": session_id,
            "coordinator_run_id": run_id,
            "session_key": session_key,
            "owner_pid": int(entry.get("owner_pid") or 0),
            "runtime_pid": int(entry.get("runtime_pid") or 0),
            "runtime_pgid": runtime_pgid,
            "started_at": float(entry.get("started_at") or now),
            "updated_at": now,
        })
        payload = self._load()
        payload["runs"][session_id] = safe
        self._save(payload)
        return copy.deepcopy(safe)

    def mark_interaction(self, session_id: str, *, kind: str, request_id: str) -> None:
        payload = self._load()
        entry = payload["runs"].get(str(session_id))
        if not isinstance(entry, dict):
            return
        entry["interaction_kind"] = str(kind or "")
        entry["interaction_request_id"] = str(request_id or "")
        entry["updated_at"] = time.time()
        self._save(payload)

    def finish(self, session_id: str, coordinator_run_id: str = "", *, status: str = "") -> bool:
        payload = self._load()
        entry = payload["runs"].get(str(session_id))
        if not isinstance(entry, dict):
            return False
        if coordinator_run_id and str(entry.get("coordinator_run_id") or "") != str(coordinator_run_id):
            return False
        del payload["runs"][str(session_id)]
        self._save(payload)
        return True

    def active(self) -> list[dict[str, Any]]:
        payload = self._load()
        return [copy.deepcopy(value) for value in payload["runs"].values() if isinstance(value, dict)]


class DurableInteractionStore:
    """Server-authoritative lifecycle for one structured CLI interaction per session.

    Raw tool input and upstream permission suggestions remain private in this
    file.  ``public_for_session`` is the only renderer projection and never
    exposes file content, edit bodies, environment values, or response payloads.
    """

    _OPEN_STATES = {
        "created", "pending", "answering", "response_committed", "awaiting_cli_ack",
    }
    _TERMINAL_STATES = {"accepted", "denied", "cancelled", "failed", "terminal"}
    _ACK_STAGES = {
        "response_committed",
        "response_read",
        "stdout_written_and_flushed",
        "mcp_response_written_and_flushed",
        "hook_exit",
        "cli_tool_result",
    }
    _PUBLIC_CONTEXT_FIELDS = {
        "blocked_path", "decision_reason", "decision_reason_type", "title",
        "display_name", "description", "risk", "agent_id",
    }

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self._lock = threading.RLock()

    @staticmethod
    def _json_copy(value: Any) -> Any:
        if value is None or isinstance(value, (str, int, float, bool)):
            return value
        if isinstance(value, dict):
            return {str(key): DurableInteractionStore._json_copy(item) for key, item in value.items()}
        if isinstance(value, (list, tuple)):
            return [DurableInteractionStore._json_copy(item) for item in value]
        aborted = getattr(value, "aborted", None)
        if aborted is not None:
            return {"present": True, "aborted": bool(aborted)}
        return {"present": True, "type": type(value).__name__}

    @staticmethod
    def response_behavior(response: Any) -> str:
        """Read the documented allow/deny decision from MCP or hook output."""
        if not isinstance(response, dict):
            return ""
        direct = str(response.get("behavior") or "").strip().lower()
        if direct:
            return direct
        hook = response.get("hookSpecificOutput")
        if not isinstance(hook, dict):
            return ""
        permission_decision = str(hook.get("permissionDecision") or "").strip().lower()
        if permission_decision:
            return permission_decision
        decision = hook.get("decision")
        return str(decision.get("behavior") or "").strip().lower() if isinstance(decision, dict) else ""

    def _empty(self) -> dict[str, Any]:
        return {"version": 1, "records": {}, "active": {}}

    def _load(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            raw = {}
        payload = self._empty()
        if isinstance(raw, dict):
            if isinstance(raw.get("records"), dict):
                payload["records"] = raw["records"]
            if isinstance(raw.get("active"), dict):
                payload["active"] = raw["active"]
        return payload

    def _save(self, payload: dict[str, Any]) -> None:
        write_json(self.path, payload)

    @staticmethod
    def _key(session_id: str, request_id: str) -> str:
        return f"{session_id}\x1f{request_id}"

    def _record(self, payload: dict[str, Any], session_id: str, request_id: str) -> dict[str, Any]:
        record = payload["records"].get(self._key(str(session_id), str(request_id)))
        if not isinstance(record, dict):
            raise ValueError("interaction request is stale or unknown")
        return record

    def create(self, entry: dict[str, Any]) -> dict[str, Any]:
        session_id = str(entry.get("session_id") or "").strip()
        request_id = str(entry.get("request_id") or entry.get("tool_use_id") or "").strip()
        tool_use_id = str(entry.get("tool_use_id") or request_id).strip()
        run_id = str(entry.get("run_id") or entry.get("coordinator_run_id") or "").strip()
        kind = str(entry.get("kind") or "").strip()
        if not session_id or not request_id or not tool_use_id or not run_id or kind not in {"question", "permission"}:
            raise ValueError("durable interaction requires session, run, request, tool use, and kind")
        now = float(entry.get("created_at") or time.time())
        key = self._key(session_id, request_id)
        with self._lock:
            payload = self._load()
            existing = payload["records"].get(key)
            if isinstance(existing, dict):
                immutable = (
                    str(existing.get("session_id") or ""),
                    str(existing.get("run_id") or ""),
                    str(existing.get("tool_use_id") or ""),
                    str(existing.get("kind") or ""),
                )
                candidate = (session_id, run_id, tool_use_id, kind)
                if immutable != candidate:
                    raise ValueError("interaction identity conflicts with durable record")
                return copy.deepcopy(existing)
            active_id = str(payload["active"].get(session_id) or "")
            if active_id:
                active = payload["records"].get(self._key(session_id, active_id))
                if isinstance(active, dict) and str(active.get("state") or "") in self._OPEN_STATES:
                    raise ValueError("session already has an unsettled interaction")

            questions = self._json_copy(entry.get("_original_questions") or entry.get("questions") or [])
            tool_input = self._json_copy(entry.get("_tool_input") or entry.get("input") or {})
            suggestions = self._json_copy(entry.get("_permission_suggestions") or entry.get("permission_suggestions") or [])
            context: dict[str, Any] = {}
            raw_context = entry.get("context") if isinstance(entry.get("context"), dict) else {}
            for field in (
                "blocked_path", "decision_reason", "decision_reason_type", "title",
                "display_name", "description", "risk", "agent_id", "signal", "abort",
            ):
                if field in entry:
                    context[field] = self._json_copy(entry.get(field))
                elif field in raw_context:
                    context[field] = self._json_copy(raw_context.get(field))
            public_display = self._json_copy(entry.get("display") or entry.get("display_payload") or {})
            record = {
                "session_id": session_id,
                "run_id": run_id,
                "request_id": request_id,
                "tool_use_id": tool_use_id,
                "bridge_request_id": str(entry.get("bridge_request_id") or ""),
                "response_mode": str(entry.get("_response_mode") or entry.get("response_mode") or ""),
                "process_identity": str(entry.get("process_identity") or ""),
                "host_channel": str(entry.get("host_channel") or ""),
                "kind": kind,
                "tool_name": str(entry.get("tool_name") or ("AskUserQuestion" if kind == "question" else "工具")),
                "questions": questions,
                "agent_id": self._json_copy(entry.get("agent_id")),
                "response_text": self._json_copy(entry.get("response")),
                "summary": str(entry.get("summary") or ""),
                "workdir": str(entry.get("workdir") or ""),
                "display": public_display if isinstance(public_display, dict) else {},
                "allowed_actions": [str(item) for item in entry.get("allowed_actions") or []],
                "context": context,
                "private": {
                    "original_questions": questions,
                    "tool_input": tool_input,
                    "permission_suggestions": suggestions,
                    "context": copy.deepcopy(context),
                    "raw_envelope": self._json_copy(entry.get("_raw_hook") or entry.get("raw_envelope") or {}),
                },
                "state": "created",
                "terminal": False,
                "ack_stages": [],
                "created_at": now,
                "updated_at": now,
            }
            payload["records"][key] = record
            payload["active"][session_id] = request_id
            self._save(payload)
            return copy.deepcopy(record)

    def _transition(self, session_id: str, request_id: str, state: str, allowed: set[str]) -> dict[str, Any]:
        with self._lock:
            payload = self._load()
            record = self._record(payload, session_id, request_id)
            current = str(record.get("state") or "")
            if current == state:
                return copy.deepcopy(record)
            if current not in allowed:
                raise ValueError(f"interaction cannot transition from {current} to {state}")
            record["state"] = state
            record["updated_at"] = time.time()
            self._save(payload)
            return copy.deepcopy(record)

    def mark_pending(self, session_id: str, request_id: str) -> dict[str, Any]:
        return self._transition(session_id, request_id, "pending", {"created"})

    def begin_answer(self, session_id: str, request_id: str) -> dict[str, Any]:
        return self._transition(session_id, request_id, "answering", {"created", "pending"})

    def commit_response(
        self,
        session_id: str,
        request_id: str,
        *,
        action: str,
        response: dict[str, Any],
    ) -> dict[str, Any]:
        response_copy = self._json_copy(response)
        with self._lock:
            payload = self._load()
            record = self._record(payload, session_id, request_id)
            if "response" in record:
                if str(record.get("action") or "") == str(action) and record.get("response") == response_copy:
                    return copy.deepcopy(record)
                raise ValueError("interaction response already contains a different decision")
            if str(record.get("state") or "") not in {"created", "pending", "answering"}:
                raise ValueError("interaction is no longer answerable")
            record["action"] = str(action)
            record["response"] = response_copy
            record["state"] = "response_committed"
            if "response_committed" not in record["ack_stages"]:
                record["ack_stages"].append("response_committed")
            record["updated_at"] = time.time()
            self._save(payload)
            return copy.deepcopy(record)

    def mark_awaiting_cli_ack(self, session_id: str, request_id: str) -> dict[str, Any]:
        return self._transition(session_id, request_id, "awaiting_cli_ack", {"response_committed"})

    def record_ack(
        self,
        session_id: str,
        request_id: str,
        stage: str,
        *,
        success: bool | None = None,
        exit_code: int | None = None,
        accepted: bool | None = None,
        protocol_ready: bool | None = None,
    ) -> dict[str, Any]:
        stage_value = str(stage or "")
        if stage_value not in self._ACK_STAGES:
            raise ValueError("unknown interaction acknowledgement stage")
        with self._lock:
            payload = self._load()
            record = self._record(payload, session_id, request_id)
            if stage_value not in record["ack_stages"]:
                record["ack_stages"].append(stage_value)
            if exit_code is not None:
                record["hook_exit_code"] = int(exit_code)
            if stage_value == "cli_tool_result":
                record["cli_tool_result_success"] = bool(success)
                behavior = self.response_behavior(record.get("response"))
                # A permitted tool can fail as a business operation (for
                # example a missing path) and still completed the permission
                # interaction.  Persist that distinction separately from the
                # tool result so a reload cannot resurrect a stale approval.
                # ``accepted`` is supplied by the broker once the transport
                # ACK has been validated; direct callers retain the legacy
                # decision-derived behaviour when it is omitted.
                decision_matches = behavior != "deny" or not bool(success)
                transport_ready = True if protocol_ready is None else bool(protocol_ready)
                interaction_accepted = (
                    bool(accepted)
                    if accepted is not None
                    else bool(transport_ready and decision_matches)
                )
                record["cli_protocol_ready"] = transport_ready
                record["cli_result_accepted"] = interaction_accepted
                if interaction_accepted and behavior == "deny":
                    state = "denied"
                elif interaction_accepted:
                    state = "accepted"
                else:
                    state = "failed"
                record["state"] = state
                record["terminal"] = True
                # Every cli_tool_result closes the interaction, including
                # protocol/decision failures.  Leaving an active pointer for
                # a terminal record makes a reload project a phantom card.
                payload["active"].pop(str(session_id), None)
            elif str(record.get("state") or "") == "response_committed":
                record["state"] = "awaiting_cli_ack"
            record["updated_at"] = time.time()
            self._save(payload)
            return copy.deepcopy(record)

    def fail_owner(
        self,
        session_id: str,
        run_id: str,
        *,
        reason: str,
        failure_code: str = "",
    ) -> dict[str, Any]:
        with self._lock:
            payload = self._load()
            request_id = str(payload["active"].get(str(session_id)) or "")
            if not request_id:
                raise ValueError("session has no durable interaction")
            record = self._record(payload, session_id, request_id)
            if run_id and str(record.get("run_id") or "") != str(run_id):
                raise ValueError("interaction belongs to a different run")
            if str(record.get("state") or "") not in self._OPEN_STATES:
                return copy.deepcopy(record)
            record["state"] = "failed"
            record["terminal"] = True
            record["failure_message"] = str(reason or "任务中断；请求未执行")
            if failure_code:
                record["failure_code"] = str(failure_code)
            record["updated_at"] = time.time()
            # A terminal owner failure must not leave the durable active
            # pointer behind.  Keeping it made a completed/restarted session
            # reload the old failed interaction as if it were current.
            if str(payload["active"].get(str(session_id)) or "") == request_id:
                payload["active"].pop(str(session_id), None)
            self._save(payload)
            return copy.deepcopy(record)

    def mark_cancelled(self, session_id: str, request_id: str, *, reason: str = "") -> dict[str, Any]:
        with self._lock:
            payload = self._load()
            record = self._record(payload, session_id, request_id)
            if str(record.get("state") or "") in {"accepted", "denied", "cancelled"}:
                return copy.deepcopy(record)
            record["state"] = "cancelled"
            record["terminal"] = True
            if reason:
                record["failure_message"] = str(reason)
            record["updated_at"] = time.time()
            payload["active"].pop(str(session_id), None)
            self._save(payload)
            return copy.deepcopy(record)

    def record_permission_denied(self, event: dict[str, Any]) -> dict[str, Any]:
        session_id = str(event.get("session_id") or "").strip()
        request_id = str(event.get("tool_use_id") or event.get("request_id") or "").strip()
        if not session_id or not request_id:
            raise ValueError("permission_denied requires session and tool use id")
        now = time.time()
        record = {
            "session_id": session_id,
            "run_id": str(event.get("run_id") or ""),
            "request_id": request_id,
            "tool_use_id": request_id,
            "tool_name": str(event.get("tool_name") or "工具"),
            "agent_id": self._json_copy(event.get("agent_id")),
            "kind": "permission",
            "state": "denied",
            "terminal": True,
            "decision_reason_type": self._json_copy(event.get("decision_reason_type")),
            "decision_reason": self._json_copy(event.get("decision_reason")),
            "message": self._json_copy(event.get("message")),
            "uuid": self._json_copy(event.get("uuid")),
            "matching_tool_result": self._json_copy(event.get("tool_result")),
            "ack_stages": ["cli_tool_result"] if isinstance(event.get("tool_result"), dict) else [],
            "created_at": now,
            "updated_at": now,
            "private": {"event": self._json_copy(event)},
        }
        with self._lock:
            payload = self._load()
            payload["records"][self._key(session_id, request_id)] = record
            payload["active"].pop(session_id, None)
            self._save(payload)
        return copy.deepcopy(record)

    def latest_for_session(self, session_id: str) -> dict[str, Any] | None:
        sid = str(session_id)
        with self._lock:
            payload = self._load()
            records = [
                value for value in payload["records"].values()
                if isinstance(value, dict) and str(value.get("session_id") or "") == sid
            ]
            if not records:
                return None
            return copy.deepcopy(max(records, key=lambda item: float(item.get("updated_at") or 0)))

    def record_for(self, session_id: str, request_id: str) -> dict[str, Any] | None:
        with self._lock:
            payload = self._load()
            record = payload["records"].get(self._key(str(session_id), str(request_id)))
            return copy.deepcopy(record) if isinstance(record, dict) else None

    @classmethod
    def _public_record(cls, record: dict[str, Any]) -> dict[str, Any]:
        state = str(record.get("state") or "")
        public = {
            "type": "interaction_request",
            "kind": str(record.get("kind") or ""),
            "request_id": str(record.get("request_id") or ""),
            "tool_use_id": str(record.get("tool_use_id") or record.get("request_id") or ""),
            "session_id": str(record.get("session_id") or ""),
            "run_id": str(record.get("run_id") or ""),
            "tool_name": str(record.get("tool_name") or ""),
            "questions": copy.deepcopy(record.get("questions") or []),
            "agent_id": copy.deepcopy(record.get("agent_id")),
            "response": copy.deepcopy(record.get("response_text")),
            "summary": str(record.get("summary") or ""),
            "workdir": str(record.get("workdir") or ""),
            "display": copy.deepcopy(record.get("display") or {}),
            "interaction_state": state,
            "terminal": bool(record.get("terminal")),
            "allowed_actions": (
                [] if state not in {"created", "pending"}
                else [str(item) for item in record.get("allowed_actions") or []]
            ),
        }
        if record.get("action"):
            public["response_action"] = str(record.get("action") or "")
        if record.get("failure_code"):
            public["failure_code"] = str(record.get("failure_code") or "")
        if state == "failed" and record.get("response"):
            public["decision"] = "deny" if cls.response_behavior(record.get("response")) == "deny" else "allow"
        context = record.get("context") if isinstance(record.get("context"), dict) else {}
        for field in cls._PUBLIC_CONTEXT_FIELDS:
            if field in context and context[field] not in (None, ""):
                public[field] = copy.deepcopy(context[field])
        if record.get("failure_message"):
            public["failure_message"] = str(record["failure_message"])
        return public

    def public_for_session(self, session_id: str) -> dict[str, Any] | None:
        sid = str(session_id)
        with self._lock:
            payload = self._load()
            request_id = str(payload["active"].get(sid) or "")
            if not request_id:
                return None
            record = payload["records"].get(self._key(sid, request_id))
            if not isinstance(record, dict):
                # A stale pointer can survive a crash or an older runtime.
                # Remove only the pointer; durable records remain untouched.
                payload["active"].pop(sid, None)
                self._save(payload)
                return None
            state = str(record.get("state") or "")
            if state not in self._OPEN_STATES:
                # Older releases left terminal failures in ``active``.  Treat
                # those records as history after reload and lazily repair the
                # pointer so a renderer cannot resurrect a phantom card.
                if str(payload["active"].get(sid) or "") == request_id:
                    payload["active"].pop(sid, None)
                    self._save(payload)
                return None
            return self._public_record(record)

    def active(self) -> list[dict[str, Any]]:
        with self._lock:
            payload = self._load()
            result: list[dict[str, Any]] = []
            for session_id, request_id in payload["active"].items():
                record = payload["records"].get(self._key(str(session_id), str(request_id)))
                if isinstance(record, dict) and str(record.get("state") or "") in self._OPEN_STATES:
                    result.append(copy.deepcopy(record))
            return result


@dataclass
class AgentRunRecord:
    session_id: str
    run_id: str
    metadata: dict[str, Any] = field(default_factory=dict)
    condition: asyncio.Condition = field(default_factory=asyncio.Condition)
    events: deque[dict[str, Any]] = field(default_factory=deque)
    sequence: int = 0
    status: str = "running"
    activity_phase: str = "starting"
    turn_started_at: float = field(default_factory=time.time)
    pending_interaction: dict[str, Any] | None = None
    awaiting_interaction_ack: dict[str, Any] | None = None
    cancel_requested: bool = False
    consuming: bool = False
    terminal: bool = False
    had_error: bool = False
    saw_done: bool = False
    task: asyncio.Task[None] | None = None

    @property
    def outcome(self) -> str:
        if self.cancel_requested:
            return "cancelled"
        return "failed" if self.had_error else "completed"


class AgentRunCoordinator:
    """Own Agent producers independently from any individual SSE subscriber."""

    def __init__(
        self,
        *,
        max_events: int = 16384,
    ) -> None:
        self._records: dict[str, AgentRunRecord] = {}
        self._removing: set[str] = set()
        self._max_events = max(64, int(max_events))

    @contextmanager
    def removing_session(self, session_id):
        sid = str(session_id)
        if sid in self._removing:
            raise SessionRemovalInProgress("会话正在删除，请稍后再试。")
        if self.has_active(sid):
            raise ActiveRunExists("运行中的会话必须先停止，才能删除。")
        self._removing.add(sid)
        try:
            yield
            self._records.pop(sid, None)
        finally:
            self._removing.remove(sid)

    def start(
        self,
        session_id: str,
        producer_factory: Callable[[], AsyncIterator[Any]] | AsyncIterator[Any],
        *,
        metadata: dict[str, Any] | None = None,
        on_terminal: Callable[[str], None] | None = None,
    ) -> AgentRunRecord:
        sid = str(session_id)
        if sid in self._removing:
            raise SessionRemovalInProgress("会话正在删除，请稍后再试。")
        current = self._records.get(sid)
        if current is not None and not current.terminal:
            raise ActiveRunExists(f"session {sid} already has an active run")
        record = AgentRunRecord(
            session_id=sid,
            run_id=str(uuid.uuid4()),
            metadata=copy.deepcopy(metadata or {}),
            events=deque(maxlen=self._max_events),
        )
        loop = asyncio.get_running_loop()
        self._records[sid] = record
        consumer = None
        try:
            producer = producer_factory() if callable(producer_factory) else producer_factory
            consumer = self._consume(record, producer, on_terminal)
            record.task = loop.create_task(consumer, name=f"viniper-agent-run:{sid}:{record.run_id}")
        except BaseException:
            if consumer is not None:
                consumer.close()
            if current is None:
                del self._records[sid]
            else:
                self._records[sid] = current
            raise
        return record

    def start_session_turn(self, session_id, producer_factory, *, session, options, metadata, save_options=None, on_terminal=None):
        """Install this turn's composer choices only while admitting its producer."""
        previous = {key: session[key] for key in options if key in session}
        applied = False
        saving = False

        def prepare():
            nonlocal applied, saving
            session.update(options)
            applied = True
            producer = producer_factory()
            if save_options is not None:
                saving = True
                save_options()
            return producer

        try:
            return self.start(session_id, prepare, metadata=metadata, on_terminal=on_terminal)
        except BaseException:
            if applied:
                for key in options:
                    session.pop(key, None)
                session.update(previous)
                if saving:
                    # Replace a pending or already saved candidate with the restored settings.
                    save_options()
            raise

    def snapshot(self, session_id: str) -> dict[str, Any] | None:
        record = self._records.get(str(session_id))
        if record is None:
            return None
        return {
            "session_id": record.session_id,
            "run_id": record.run_id,
            "active": not record.terminal,
            "terminal": record.terminal,
            "status": record.status,
            "activity_phase": record.activity_phase,
            "turn_started_at": record.turn_started_at,
            "sequence": record.sequence,
            "first_sequence": record.events[0]["sequence"] if record.events else record.sequence + 1,
            "pending_interaction": copy.deepcopy(record.pending_interaction),
            "awaiting_interaction_ack": copy.deepcopy(record.awaiting_interaction_ack),
            "cancel_requested": record.cancel_requested,
            "input_ready": bool(record.metadata.get("input_ready")),
        }

    def has_active(self, session_id: str) -> bool:
        record = self._records.get(str(session_id))
        return bool(record is not None and not record.terminal)

    def run_metadata(self, session_id: str) -> dict[str, Any]:
        record = self._records.get(str(session_id))
        if record is None or record.terminal:
            return {}
        return copy.deepcopy(record.metadata)

    async def subscribe(
        self,
        session_id: str,
        run_id: str,
        *,
        after_sequence: int = 0,
    ) -> AsyncIterator[dict[str, Any]]:
        record = self._records.get(str(session_id))
        if record is None or record.run_id != str(run_id):
            return
        cursor = max(0, int(after_sequence or 0))
        while True:
            async with record.condition:
                gap = bool(record.events and cursor < record.events[0]["sequence"] - 1)
                ready = [event for event in record.events if int(event.get("sequence") or 0) > cursor]
                if not ready and record.terminal:
                    return
                if not ready:
                    await record.condition.wait()
                    continue
            if gap:
                yield {"type": "replay_gap", "session_id": record.session_id, "run_id": record.run_id}
                return
            for event in ready:
                cursor = max(cursor, int(event.get("sequence") or 0))
                yield dict(event)

    async def commit_interaction_response(
        self,
        session_id: str,
        request_id: str,
        *,
        response_action: str = "",
    ) -> None:
        record = self._records.get(str(session_id))
        if record is None or record.terminal:
            return
        awaiting_id = str((record.awaiting_interaction_ack or {}).get("request_id") or "")
        if awaiting_id == str(request_id):
            return
        pending_id = str((record.pending_interaction or {}).get("request_id") or "")
        if pending_id and pending_id != str(request_id):
            return
        record.pending_interaction = None
        record.awaiting_interaction_ack = {"request_id": str(request_id)}
        record.status = "awaiting_cli_ack"
        payload = {
            "type": "interaction_response_committed",
            "request_id": str(request_id),
            "session_id": record.session_id,
        }
        if response_action:
            payload["response_action"] = str(response_action)
        await self._publish(record, payload)

    async def acknowledge_interaction(
        self,
        session_id: str,
        request_id: str,
        *,
        success: bool,
        reason: str = "",
        failure_code: str = "",
    ) -> None:
        record = self._records.get(str(session_id))
        if record is None or record.terminal:
            return
        awaiting_id = str((record.awaiting_interaction_ack or {}).get("request_id") or "")
        if not awaiting_id and record.status in {"running", "failed"}:
            return
        if awaiting_id and awaiting_id != str(request_id):
            return
        record.pending_interaction = None
        record.awaiting_interaction_ack = None
        record.status = "running" if success else "failed"
        if not success:
            record.had_error = True
        payload = {
            "type": "interaction_resolved",
            "request_id": str(request_id),
            "success": bool(success),
            "session_id": record.session_id,
        }
        if reason:
            payload["reason"] = str(reason)
        if failure_code:
            payload["failure_code"] = str(failure_code)
        await self._publish(record, payload)

    async def resolve_interaction(self, session_id: str, request_id: str) -> None:
        """Compatibility path for non-hook interactions accepted on stdin."""
        await self.acknowledge_interaction(session_id, request_id, success=True)

    async def request_cancel(self, session_id: str) -> None:
        record = self._records.get(str(session_id))
        if record is None or record.terminal:
            return
        record.cancel_requested = True
        record.pending_interaction = None
        record.awaiting_interaction_ack = None
        record.status = "cancelled"
        await self._publish(record, {
            "type": "run_status",
            "status": "cancelled",
            "session_id": record.session_id,
        })

    @staticmethod
    def _interrupt_producer(record):
        record.cancel_requested = True
        if record.consuming and record.task is not asyncio.current_task():
            record.consuming = False
            record.task.cancel()

    async def cancel(self, session_id: str) -> bool:
        record = self._records.get(str(session_id))
        if record is None or record.terminal:
            return False
        if not record.cancel_requested:
            await self.request_cancel(session_id)
        task = record.task
        if task is not None and task is not asyncio.current_task() and not task.done():
            self._interrupt_producer(record)
            await asyncio.gather(task, return_exceptions=True)
        return True

    async def shutdown(self) -> None:
        records = [r for r in self._records.values() if r.task and not r.task.done()]
        for record in records:
            self._interrupt_producer(record)
        await asyncio.gather(*(r.task for r in records), return_exceptions=True)

    _activity_phases = {
        "queue_dispatch": "starting", "thinking": "thinking", "thinking_delta": "thinking",
        "text": "output", "tool_start": "tool", "tool_result": "resume",
        "permission_resolved": "resume", "interaction_resolved": "resume",
    }

    async def _publish(self, record: AgentRunRecord, payload: dict[str, Any]) -> dict[str, Any]:
        kind = payload.get("type")
        event = dict(payload) if kind in {"text", "thinking", "thinking_delta", "heartbeat", "working_status"} else copy.deepcopy(payload)
        if kind == "done":
            event["status"] = record.outcome
        phase = self._activity_phases.get(kind)
        if kind == "working_status":
            phase = event.get("phase") or "notice"
        if kind == "steering" and event.get("start_new_message"):
            phase = "resume"
        if kind == "queue_dispatch" or (kind == "steering" and event.get("start_new_message")):
            record.turn_started_at = time.time()
            event["turn_started_at"] = record.turn_started_at
        elif record.sequence == 0:
            event["turn_started_at"] = record.turn_started_at
        if phase and phase != record.activity_phase:
            record.activity_phase = phase
            event["activity_phase"] = phase
        record.sequence += 1
        event["sequence"] = record.sequence
        engine_run_id = str(event.get("engine_run_id") or event.get("run_id") or "")
        if engine_run_id and engine_run_id != record.run_id:
            event["engine_run_id"] = engine_run_id
        event["run_id"] = record.run_id
        event.setdefault("session_id", record.session_id)
        record.events.append(event)
        async with record.condition:
            record.condition.notify_all()
        return event

    def _project_event(self, record: AgentRunRecord, payload: dict[str, Any]) -> None:
        event_type = str(payload.get("type") or "")
        if event_type == "discussion_peer" and (payload.get("message") or {}).get("error"):
            record.had_error = True
        if event_type == "interaction_request":
            record.pending_interaction = copy.deepcopy(payload)
            record.awaiting_interaction_ack = None
            record.status = "waiting_input"
        elif event_type == "permission_request":
            pending = copy.deepcopy(payload)
            engine_run_id = str(pending.get("engine_run_id") or pending.get("run_id") or "")
            if engine_run_id and engine_run_id != record.run_id:
                pending["engine_run_id"] = engine_run_id
            pending["run_id"] = record.run_id
            pending.setdefault("session_id", record.session_id)
            record.pending_interaction = pending
            record.awaiting_interaction_ack = None
            record.status = "waiting_input"
        elif event_type == "permission_resolved":
            pending_call_id = str((record.pending_interaction or {}).get("call_id") or "")
            resolved_call_id = str(payload.get("call_id") or payload.get("request_id") or "")
            if not pending_call_id or pending_call_id == resolved_call_id:
                record.pending_interaction = None
                record.awaiting_interaction_ack = None
                record.status = "running"
        elif event_type == "interaction_response_committed":
            record.pending_interaction = None
            record.awaiting_interaction_ack = {"request_id": str(payload.get("request_id") or "")}
            record.status = "awaiting_cli_ack"
        elif event_type == "interaction_resolved":
            record.pending_interaction = None
            record.awaiting_interaction_ack = None
            record.status = "running" if payload.get("success", True) else "failed"
            if payload.get("success") is False:
                record.had_error = True
        elif event_type == "queue_dispatch":
            record.pending_interaction = None
            record.status = "running"
            record.had_error = False
            record.saw_done = False
        elif event_type in {"assistant_start", "runtime_started", "working_status"}:
            if not record.cancel_requested:
                record.status = "running"
            if event_type == "runtime_started":
                record.metadata["input_ready"] = True
        elif event_type == "error":
            record.had_error = True
            record.status = "failed"
        elif event_type == "done":
            if payload.get("status") == "failed":
                record.had_error = True
            elif payload.get("status") == "cancelled":
                record.cancel_requested = True
            record.saw_done = True
            record.pending_interaction = None
            record.awaiting_interaction_ack = None
            record.status = record.outcome

    async def _consume(self, record: AgentRunRecord, producer: AsyncIterator[Any], on_terminal) -> None:
        try:
            try:
                if record.cancel_requested:
                    return
                record.consuming = True
                async for payload in producer:
                    if not isinstance(payload, dict):
                        continue
                    self._project_event(record, payload)
                    await self._publish(record, payload)
            finally:
                record.consuming = False
                close = getattr(producer, "aclose", None)
                if close is not None:
                    await close()
        except asyncio.CancelledError:
            record.cancel_requested = True
            record.status = "cancelled"
            raise
        except Exception as exc:
            record.had_error = True
            record.status = "failed"
            await self._publish(record, {"type": "error", "content": f"Agent 运行协调器失败：{exc}"})
        finally:
            if not record.saw_done and not record.cancel_requested and not record.had_error:
                record.had_error = True
                record.status = "failed"
                await self._publish(record, {"type": "error", "content": "Agent 任务流意外结束。"})
            if on_terminal is not None:
                try:
                    on_terminal(record.outcome)
                except Exception:
                    record.had_error = True
                    await self._publish(record, {"type": "error", "content": "本轮已结束，会话状态暂未保存。"})
            if not record.saw_done:
                await self._publish(record, {"type": "done"})
            record.pending_interaction = None
            record.awaiting_interaction_ack = None
            record.terminal = True
            record.metadata["input_ready"] = False
            record.status = record.outcome
            async with record.condition:
                record.condition.notify_all()
