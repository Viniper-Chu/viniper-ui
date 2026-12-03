"""Recovery, delayed saves and publication of the native desktop session snapshot."""

from __future__ import annotations

import json
import os
import shutil
import sys
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

from atomic_file import atomic_text_writer, write_json


class SessionSnapshotStore:
    def __init__(self, path: Path, normalize: Callable[[str, dict], dict]) -> None:
        self.path = path
        self.backup = path.with_suffix(".json.bak")
        self.removals = path.with_suffix(".removals.json")
        self.retired_sources = path.with_suffix(".retired-sources.json")
        self._normalize = normalize
        self._lock = threading.Lock()
        self._timer: threading.Timer | None = None
        self._pending: str | None = None
        self._unreadable = False
        self._archived = False
        self._recovered = False

    def _read(self, path: Path) -> dict[str, dict[str, Any]] | None:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError, RecursionError):
            return None
        if not isinstance(raw, dict):
            return None
        return {sid: self._normalize(sid, record) for sid, record in raw.items() if isinstance(record, dict)}

    def confirmed_records(self):
        """Read the primary catalogue before disposing of an unconfirmed upload."""
        with self._lock:
            try:
                records = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError, RecursionError) as exc:
                raise OSError("会话主目录无法确认，暂存附件已保留") from exc
            if not isinstance(records, dict) or any(not isinstance(row, dict) for row in records.values()):
                raise OSError("会话主目录无法确认，暂存附件已保留")
            return records

    def load(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            self._unreadable = self._archived = self._recovered = False
            if not self.path.exists():
                return {}
            loaded = self._read(self.path)
            if loaded is not None:
                return loaded

            self._unreadable = True
            archive = self.path.with_name(f"sessions.corrupt-{int(time.time() * 1000)}.json")
            if archive.exists():
                archive = self.path.with_name(f"sessions.corrupt-{uuid.uuid4().hex}.json")
            try:
                shutil.copy2(self.path, archive)
                self._archived = True
            except OSError:
                pass
            try:
                recovered = self._read(self.backup)
            except Exception:
                # A historical backup can contain records the normalizer cannot recover.
                recovered = None
            if recovered is not None:
                self._recovered = True
                print(f"  Warning: restored {len(recovered)} sessions from {self.backup.name} (original archived={self._archived}).", file=sys.stderr)
                return recovered
            print(f"  Warning: {self.path.name} failed to parse; refusing to overwrite original file (backup={self._archived}).", file=sys.stderr)
            return {}

    def _can_publish(self, sessions):
        return not self._unreadable or self._recovered or (self._archived and bool(sessions))

    @staticmethod
    def _read_ids(path: Path) -> set[str]:
        try:
            ids = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return set()
        except ValueError as exc:
            raise OSError("会话清理记录无法读取，原文件已保留。") from exc
        if not isinstance(ids, list) or not all(isinstance(sid, str) and sid for sid in ids):
            raise OSError("会话清理记录格式无效，原文件已保留。")
        return set(ids)

    def deleted_source_ids(self) -> set[str]:
        """A surviving or restored shell row still takes precedence over its prior deletion."""
        return self._read_ids(self.retired_sources)

    def _removal_records(self) -> dict:
        try:
            stored = json.loads(self.removals.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except ValueError as exc:
            raise OSError("会话清理记录无法读取，原文件已保留。") from exc
        if isinstance(stored, list) and all(isinstance(sid, str) and sid for sid in stored):
            return dict.fromkeys(stored)
        records = stored.get("sessions") if isinstance(stored, dict) and stored.get("version") == 2 else None
        if not isinstance(records, dict) or not all(isinstance(sid, str) and sid and
                (value is None or (isinstance(value, dict) and isinstance(value.get("owner"), str)
                 and isinstance(value.get("ticket"), str) and value["ticket"])) for sid, value in records.items()):
            raise OSError("会话清理记录格式无效，原文件已保留。")
        return records

    def _write_removals(self, records):
        if records:
            payload = {"version":2, "sessions":records} if any(records.values()) else sorted(records)
            write_json(self.removals, payload, compact=True)
        else:
            self.removals.unlink(missing_ok=True)

    def pending_removals(self, only=None):
        with self._lock:
            if self._unreadable or not self.path.is_file():
                return {}
            return {sid: receipt for sid, receipt in self._removal_records().items() if only is None or sid == only}

    def finish_removal(self, sessions, sid, receipt, cleanup):
        """Clear the exact ticket once its private files have no remaining owners."""
        with self._lock:
            if self._unreadable or not self.path.is_file():
                return
            pending = self._removal_records()
            if sid not in pending or pending[sid] != receipt:
                return
            if sid not in sessions and not cleanup(sid):
                return
            del pending[sid]
            self._write_removals(pending)

    def commit_record(self, sessions: dict, session_id: str, record: dict | None, *, removal=None) -> None:
        self.commit_records(sessions, {session_id: record}, removal_receipts={session_id: removal})

    def commit_records(self, sessions: dict, changes: dict[str, dict | None], *, removal_receipts=None) -> None:
        """Write the batch once before exposing any change to readers or active streams."""
        if not changes:
            return
        with self._lock:
            candidate = dict(sessions)
            removed = set()
            for sid, record in changes.items():
                if record is None:
                    if sid in candidate:
                        del candidate[sid]
                        removed.add(sid)
                else:
                    candidate[sid] = record
            if not self._can_publish(candidate):
                raise OSError("无法安全保存会话目录，原文件已保留。")
            if removed:
                source_ids = {str(sessions[sid]["source_session_id"]) for sid in removed
                              if sessions[sid].get("source") == "harness-runtime" and sessions[sid].get("source_session_id")}
                if source_ids:
                    excluded = self.deleted_source_ids()
                    if not source_ids.issubset(excluded):
                        write_json(self.retired_sources, sorted(excluded | source_ids), compact=True)
                pending = self._removal_records()
                updated = {**pending, **{sid: (removal_receipts or {}).get(sid) for sid in removed}}
                if pending != updated:
                    self._write_removals(updated)
            self._write_confirmed(json.dumps(candidate, ensure_ascii=False, indent=2))
            self._cancel_timer()
            self._pending = None
            for sid, record in changes.items():
                if record is None:
                    sessions.pop(sid, None)
                elif sid not in sessions:
                    sessions[sid] = record
                elif sessions[sid] is not record:
                    # An active stream retains a reference to its session row.
                    sessions[sid].clear()
                    sessions[sid].update(record)

    def save(self, sessions: dict, *, immediate: bool = True) -> None:
        with self._lock:
            if not self._can_publish(sessions):
                return
            self._pending = json.dumps(sessions, ensure_ascii=False, indent=2)
            self._cancel_timer()
            if immediate:
                self._publish()
                return

            def on_timer() -> None:
                with self._lock:
                    if self._timer is timer:
                        self._timer = None
                        self._publish()

            timer = threading.Timer(0.25, on_timer)
            timer.daemon = True
            self._timer = timer
            timer.start()

    def flush(self) -> None:
        with self._lock:
            self._cancel_timer()
            self._publish()

    def _cancel_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _publish(self) -> None:
        if self._pending is None:
            return
        self._write_confirmed(self._pending)
        self._pending = None

    def _write_confirmed(self, serialized: str) -> None:
        try:
            self._write(serialized)
        except OSError as failure:
            # A replacement may already be visible even when its acknowledgement was lost.
            try:
                with self.path.open(encoding="utf-8") as saved:
                    chunk = 65536
                    matches = all(saved.read(chunk) == serialized[start:start + chunk]
                                  for start in range(0, len(serialized), chunk)) and not saved.read(1)
            except (OSError, UnicodeError) as read_error:
                raise failure from read_error
            if not matches:
                raise
        self._unreadable = self._archived = self._recovered = False

    def _write(self, serialized: str) -> None:
        with atomic_text_writer(self.path) as stream:
            stream.write(serialized)
            stream.flush()
            os.fsync(stream.fileno())
            # During recovery the backup is the last good snapshot. Never
            # replace it with the corrupt primary while republishing.
            if not self._unreadable:
                try:
                    if self.path.stat().st_size > 2:
                        shutil.copy2(self.path, self.backup)
                except OSError:
                    pass
