"""Persistent, session-scoped FIFO for messages queued behind Agent runs."""

from __future__ import annotations

import copy
from collections.abc import Callable
from contextlib import aclosing, contextmanager
import json
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from atomic_file import write_json


class QueueStorageError(OSError):
    """The saved queue cannot be read or updated."""


class AgentQueueStore:
    def __init__(self, path: str | Path, *, delivered_ids: Callable[[str], set[str]] | None = None, staging=None) -> None:
        self.path = Path(path)
        self._lock = threading.RLock()
        # Local handoff outcomes survive an uncertain file write. None means the producer started.
        self._handoffs: dict[str, dict[str, str | None]] = {}
        self.staging = staging
        self._needs_readback = False
        self._readback()
        recovered = {}
        for sid, rows in self._data["sessions"].items():
            uncertain = {row.get("id") for row in rows if row.get("status") in {"dispatching", "unconfirmed"}}
            received = uncertain.intersection(delivered_ids(sid)) if uncertain and delivered_ids else set()
            items = []
            for row in rows:
                if row.get("id") in received:
                    continue
                status = row.get("status")
                if status == "dispatching":
                    row = dict(row, status="unconfirmed")
                elif status == "queued":
                    row = dict(row, status="paused")
                items.append(row)
            recovered[sid] = items
        if recovered != self._data["sessions"]:
            self._commit({**self._data, "sessions": recovered})

    def _load(self) -> dict[str, Any]:
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {"version": 1, "sessions": {}}
        except (OSError, ValueError) as exc:
            raise QueueStorageError("无法读取已保存的待发送消息。") from exc
        if (not isinstance(payload, dict) or payload.get("version", 1) != 1
                or not isinstance(payload.get("sessions"), dict)
                or any(not isinstance(items, list) or any(not isinstance(row, dict) for row in items)
                       for items in payload["sessions"].values())):
            raise QueueStorageError("待发送消息文件格式无法识别，原文件已保留。")
        return payload

    def _commit(self, data, staged_item=None):
        try:
            write_json(self.path, data, compact=True)
            if staged_item is not None:
                self.staging.finish(staged_item["id"], staged_item)
        except OSError as exc:
            self._needs_readback = True
            self._readback()
            if self._data != data:
                raise QueueStorageError("待发送消息保存失败。") from exc
        self._data = data

    def _readback(self):
        data = self._load()
        if self.staging and self.staging.has_pending():
            rows = {row["id"]: row for items in data["sessions"].values() for row in items if row.get("id")}
            try:
                self.staging.recover(rows)
            except OSError as exc:
                raise QueueStorageError("待发送附件尚未完成核对。") from exc
        self._data = data
        self._needs_readback = False

    @contextmanager
    def _catalog(self):
        with self._lock:
            if self._needs_readback:
                self._readback()
            yield

    @contextmanager
    def _edit(self, session_id, *, staged_item=None):
        sid = str(session_id)
        with self._catalog():
            sessions = self._data["sessions"]
            original = sessions.get(sid, [])
            handoffs = self._handoffs.get(sid, {})
            items = []
            for row in original:
                key = row.get("id")
                if key in handoffs:
                    if handoffs[key] is None:
                        continue
                    if row.get("status") == "dispatching":
                        row = dict(row, status=handoffs[key])
                items.append(dict(row))
            yield items
            if items != original:
                self._commit({**self._data, "sessions": {**sessions, sid: items}}, staged_item)
            self._handoffs.pop(sid, None)

    def list(self, session_id: str) -> list[dict[str, Any]]:
        with self._catalog():
            if session_id in self._handoffs:
                with self._edit(session_id):
                    pass  # Confirm the last handoff before exposing the FIFO.
            return copy.deepcopy(self._data["sessions"].get(str(session_id), []))

    def discard_session(self, session_id: str) -> None:
        with self._catalog():
            sessions = self._data["sessions"]
            if session_id in sessions:
                remaining = dict(sessions)
                del remaining[session_id]
                self._commit({**self._data, "sessions": remaining})
            self._handoffs.pop(session_id, None)

    def enqueue(
        self,
        session_id: str,
        text: str,
        *,
        mode: str = "",
        model: str = "",
        permission_mode: str = "",
        attachments: list[dict[str, Any]] | None = None,
        raw_attachments=None,
    ) -> dict[str, Any]:
        sid = str(session_id or "").strip()
        content = str(text or "").strip()
        if not sid or not content:
            raise ValueError("session_id and text are required")
        item = {
            "id": uuid.uuid4().hex,
            "session_id": sid,
            "mode": str(mode or ""),
            "text": content,
            "attachments": copy.deepcopy(attachments or []),
            "model": str(model or ""),
            "permission_mode": str(permission_mode or ""),
            "status": "queued",
            "created_at": time.time(),
            "updated_at": time.time(),
        }
        with self._edit(sid, staged_item=item if raw_attachments else None) as items:
            if raw_attachments:
                if self.staging is None or attachments:
                    raise ValueError("raw attachments require a single configured attachment store")
                item["attachments"] = self.staging.prepare(item["id"], sid, raw_attachments)
            items.append(item)
        return copy.deepcopy(item)

    def edit(self, session_id: str, item_id: str, text: str) -> dict[str, Any]:
        content = str(text or "").strip()
        if not content:
            raise ValueError("queued text is required")
        with self._edit(session_id) as items:
            item = self._find(items, item_id)
            if item.get("status") not in {"queued", "paused"}:
                raise ValueError("请先核对该消息的派发状态。")
            item.update(text=content, updated_at=time.time())
        return copy.deepcopy(item)

    def cancel(self, session_id: str, item_id: str) -> dict[str, Any]:
        with self._edit(session_id) as items:
            item = self._find(items, item_id)
            if item.get("status") == "dispatching":
                raise ValueError("dispatching item cannot be cancelled")
            items.remove(item)
        return copy.deepcopy(item)

    @staticmethod
    def _find(items, item_id):
        for item in items:
            if str(item.get("id")) == str(item_id):
                return item
        raise KeyError("queued item not found")

    def claim_next(self, session_id: str) -> dict[str, Any] | None:
        with self._edit(session_id) as items:
            if not items or items[0].get("status") not in {"queued", "paused"}:
                return None
            item = items[0]
            # This exact item has not been handed to the caller until the edit returns.
            self._handoffs.setdefault(session_id, {})[item["id"]] = item["status"]
            item.update(status="dispatching", updated_at=time.time())
        return copy.deepcopy(item)

    def mark_started(self, session_id: str, item_id: str) -> None:
        with self._catalog():
            item = self._find(self._data["sessions"].get(session_id, []), item_id)
            if item.get("status") != "dispatching":
                raise KeyError("dispatching item not found")
            self._handoffs.setdefault(session_id, {})[item_id] = None
            with self._edit(session_id):
                pass

    def retry(self, session_id: str, item_id: str) -> dict[str, Any]:
        with self._edit(session_id) as items:
            item = self._find(items, item_id)
            if item.get("status") != "unconfirmed":
                raise ValueError("只有待核对的消息可以重新排队。")
            item.update(status="queued", updated_at=time.time())
        return copy.deepcopy(item)

    def pause_dispatch(self, session_id: str, item_id: str) -> dict[str, Any]:
        with self._edit(session_id) as items:
            item = self._find(items, item_id)
            if item.get("status") == "dispatching":
                item.update(status="paused", updated_at=time.time())
        return copy.deepcopy(item)

    def pause_pending(self, session_id: str) -> list[dict[str, Any]]:
        with self._edit(session_id) as items:
            for item in items:
                status = item.get("status")
                if status == "queued":
                    item.update(status="paused", updated_at=time.time())
                elif status == "dispatching":
                    item.update(status="unconfirmed", updated_at=time.time())
        return copy.deepcopy(items)

async def stream_queued_conversation(session_id, user_msg, is_guidance=False, model=None, permission_mode=None,
                                     attachments=None, suppress_user_message=False, display_prompt=None, admitted_message=None, *,
                                     queue, stream, is_completed):
    """Follow a completed turn with its next committed FIFO item, emitting structured events."""
    item = None
    options = dict(is_guidance=is_guidance, model=model, permission_mode=permission_mode,
                   attachments=attachments or [], suppress_user_message=suppress_user_message, display_prompt=display_prompt)
    if admitted_message is not None:
        options["admitted_message"] = admitted_message
    try:
        while True:
            started = failed = done = False
            async with aclosing(stream(session_id, user_msg, **options)) as events:
                async for event in events:
                    kind = event.get("type")
                    if not started and kind in {"assistant_start", "runtime_started"}:
                        started = True
                        if item is not None:
                            try:
                                queue().mark_started(session_id, item["id"])
                            except QueueStorageError as exc:
                                # A lost receipt must never cancel or repeat a producer already handed off.
                                yield {"type": "queue_error", "content": str(exc)}
                            else:
                                yield {"type": "queue_removed", "session_id": session_id, "item_id": item["id"]}
                    elif kind == "done":
                        done = True
                        failed = failed or event.get("status") in {"failed", "cancelled"}
                    elif kind == "error":
                        failed = True
                    yield event

            if item is not None and not started:
                queue().pause_dispatch(session_id, item["id"])
                return
            if not done or failed or not is_completed(session_id):
                return
            item = queue().claim_next(session_id)
            if item is None:
                return
            yield {"type": "queue_dispatch", "session_id": session_id,
                   "item": {key: copy.deepcopy(item.get(key)) for key in
                            ("id", "text", "attachments", "model", "permission_mode", "mode", "status", "created_at")}}
            user_msg = item["text"]
            options = dict(model=item.get("model") or options["model"],
                           permission_mode=item.get("permission_mode") or options["permission_mode"],
                           attachments=item.get("attachments") or [], queue_item_id=item["id"])
    except QueueStorageError as exc:
        yield {"type": "queue_error", "content": str(exc)}
    finally:
        try:
            queue().pause_pending(session_id)
        except QueueStorageError:
            # The queue reports storage errors on reads; shutdown must preserve the chat outcome.
            pass
