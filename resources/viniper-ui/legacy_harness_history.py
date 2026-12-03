"""Translate retired Harness histories into edits to the native session catalogue."""
from __future__ import annotations

import math
import ntpath
import time
from typing import Any


# These are the two retired Harness work roots whose sessions were migrated
# into the current Harness SQLite domain.  They are deliberately matched as
# exact normalized paths so current Workstation sessions (including a
# Workstation install path) are never projected as legacy records.
LEGACY_HARNESS_WORKDIRS = {
    ntpath.normcase(ntpath.normpath(r"D:\Agent")),
    ntpath.normcase(ntpath.normpath(r"C:\Users\13968\AppData\Local\Programs\Viniper Harness Preview")),
}
SESSION_PROJECTION_VERSION = "legacy-final-cleanup-r3"
_SOURCE_FIELDS = ("name", "workdir", "pinned", "unread", "last_run_status", "permission_mode")

def _source_epoch_seconds(value: Any, fallback: float = 0) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return fallback
    if not math.isfinite(number) or number <= 0:
        return fallback
    return number / 1000 if number > 100_000_000_000 else number


def _source_revision(source: dict) -> float:
    return _source_epoch_seconds(source.get("updatedAt"), _source_epoch_seconds(source.get("createdAt")))


def _legacy_workdir(value: Any) -> bool:
    normalized = ntpath.normcase(ntpath.normpath(str(value or "").strip()))
    return normalized in LEGACY_HARNESS_WORKDIRS


def _projected_permission_mode(value: Any) -> str:
    mode = str(value or "").strip()
    if mode in {"auto", "acceptEdits"}:
        return "acceptEdits"
    if mode == "plan":
        return "plan"
    return "default"


def _projected_message(source_session_id: str, index: int, raw: Any, created: float) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    role = str(raw.get("role") or "").strip().lower()
    if role not in {"user", "assistant", "system"}:
        return None
    content = raw.get("content") if isinstance(raw.get("content"), str) else raw.get("text")
    if not isinstance(content, str):
        return None
    source_message_id = str(raw.get("id") or f"message-{index}")
    message: dict[str, Any] = {
        "id": f"legacy-{source_session_id}-{source_message_id}",
        "role": role,
        "content": content,
        "created": _source_epoch_seconds(raw.get("createdAt"), created),
        "status": str(raw.get("status") or "completed"),
        "source": "harness-runtime",
        "source_message_id": source_message_id,
    }
    for key in ("attachments", "fileReferences"):
        values = raw.get(key)
        if not isinstance(values, list):
            continue
        safe_values: list[dict[str, Any]] = []
        for item in values:
            if not isinstance(item, dict):
                continue
            try:
                size = max(0, int(item.get("size") or 0))
            except (TypeError, ValueError, OverflowError):
                size = 0
            safe_item = {
                "id": str(item.get("id") or ""),
                "name": str(item.get("name") or item.get("fileName") or ""),
                "path": str(item.get("path") or item.get("relativePath") or ""),
                "mime": str(item.get("mime") or item.get("mimeType") or ""),
                "size": size,
            }
            if any(safe_item[key] for key in ("id", "name", "path")):
                safe_values.append(safe_item)
        if safe_values:
            message[key] = safe_values
    return message


def _projected_shell_session(source: dict[str, Any], existing: dict) -> dict[str, Any]:
    source_id = str(source.get("id") or "").strip()
    workdir = str(source.get("workingDirectory") or "").strip()
    revision = _source_revision(source)
    created = (_source_epoch_seconds(source.get("createdAt")) or _source_epoch_seconds(existing.get("created"))
               or revision or time.time())
    updated = revision or _source_epoch_seconds(existing.get("updated"), created)
    source_messages = source.get("messages") if isinstance(source.get("messages"), list) else []
    messages = [
        projected
        for index, raw in enumerate(source_messages)
        if (projected := _projected_message(source_id, index, raw, created)) is not None
    ]
    source_status = str(source.get("status") or "idle")
    last_run_status = source_status if source_status in {"running", "completed", "failed", "cancelled"} else ""
    projected = {
        "id": f"legacy-harness-{source_id}",
        "mode": "viniper",
        "messages": messages,
        "created": created,
        "updated": updated,
        "name": str(source.get("title") or "Viniper Harness 会话"),
        "workdir": workdir,
        "pinned": bool(source.get("pinned")),
        "unread": bool(source.get("unread")),
        "last_run_status": last_run_status,
        "claude_session_id": "",
        "claude_initialized": False,
        "summary": "",
        "permission_mode": _projected_permission_mode(source.get("permissionMode")),
        "source": "harness-runtime",
        "source_session_id": source_id,
        "source_updated_at": revision,
        "imported_at": time.time(),
        "migration_version": SESSION_PROJECTION_VERSION,
    }
    projected["source_defaults"] = {key: projected[key] for key in _SOURCE_FIELDS}
    return projected


def _refresh(existing: dict, projected: dict) -> dict:
    # The source owns its imported prefix. A follow-up written in the native chat has its own owner.
    native_messages = [message for message in existing.get("messages", [])
                       if not (isinstance(message, dict) and message.get("source") == "harness-runtime"
                               and message.get("source_message_id"))]
    previous_revision = _source_epoch_seconds(existing.get("source_updated_at"), 0)
    locally_edited = bool(native_messages) or _source_epoch_seconds(existing.get("updated"), 0) > previous_revision
    defaults = existing.get("source_defaults")
    merged = {**projected, **existing}
    for key in _SOURCE_FIELDS:
        unchanged = existing.get(key) == defaults[key] if isinstance(defaults, dict) and key in defaults else not locally_edited
        if unchanged:
            merged[key] = projected[key]
    merged.update(messages=[*projected["messages"], *native_messages],
                  source_updated_at=projected["source_updated_at"], source_defaults=projected["source_defaults"],
                  updated=max(projected["updated"], _source_epoch_seconds(existing.get("updated"), 0)),
                  imported_at=existing.get("imported_at", projected["imported_at"]),
                  migration_version=SESSION_PROJECTION_VERSION)
    return merged


def _session_rows(payload):
    rows = payload.get("sessions") if isinstance(payload, dict) else None
    return rows if isinstance(rows, list) else []


def _candidates(rows, sessions, excluded):
    by_source = {}
    for sid, row in sessions.items():
        if row.get("mode") == "viniper" and row.get("source_session_id"):
            by_source.setdefault(str(row["source_session_id"]), sid)
    candidates = {}
    for row in rows:
        if not isinstance(row, dict) or str(row.get("engineId") or "").strip().lower() != "viniper":
            continue
        source_id = str(row.get("id") or "").strip()
        if not source_id or not _legacy_workdir(row.get("workingDirectory")):
            continue
        sid = by_source.get(source_id)
        if sid is None and source_id in excluded:
            continue
        if sid is not None:
            saved = _source_epoch_seconds(sessions[sid].get("source_updated_at"), 0)
            revision = _source_revision(row)
            if revision and saved >= revision:
                continue
        candidates[source_id] = sid, row
    return candidates


async def import_history(read_snapshot, sessions, store):
    headers = _session_rows(await read_snapshot(metadata_only=True))
    excluded = store.deleted_source_ids()
    candidates = _candidates(headers, sessions, excluded)
    # An older host may already have supplied complete rows.
    records = [row for _, row in candidates.values() if isinstance(row.get("messages"), list)]
    requested = [key for key, (_, row) in candidates.items() if not isinstance(row.get("messages"), list)]
    if requested:
        selected = _session_rows(await read_snapshot(session_ids=requested))
        wanted = set(requested)
        records.extend(row for row in selected if isinstance(row, dict) and row.get("id") in wanted
                       and isinstance(row.get("messages"), list))
        # A native delete or a newer import can complete while waiting for the owner.
        excluded = store.deleted_source_ids()
    changes = {}
    imported = updated = message_count = 0
    for source_id, (sid, source) in _candidates(records, sessions, excluded).items():
        projected = _projected_shell_session(source, sessions.get(sid, {}))
        count = len(projected["messages"])
        if sid is None:
            base = projected["id"]
            sid = base
            suffix = 2
            while sid in sessions or sid in changes:
                sid = f"{base}-{suffix}"
                suffix += 1
            imported += 1
        else:
            projected = _refresh(sessions[sid], projected)
            if projected == sessions[sid]:
                continue
            updated += 1
        projected["id"] = sid
        changes[sid] = projected
        message_count += count
    if changes:
        store.commit_records(sessions, changes)
    return {"source_count": len(headers), "imported_count": imported, "updated_count": updated,
            "message_count": message_count, "changed": bool(changes)}
