"""Checkpoint live usage observations without making model output depend on disk writes."""
from __future__ import annotations

import json
from time import monotonic
from pathlib import Path

from atomic_file import write_json


class UsageRecords:
    """One ledger owns and locks this record set. Only its touched keys are written back."""

    def __init__(self, path: Path, collection: str, *, header=None, merge=None):
        self.path = path
        self.collection = collection
        self.header = header or {}
        self.merge = merge or (lambda saved, observed: {**saved, **observed})
        self._pending = {}
        self._next_attempt = 0.0
        self.write_failed = False
        try:
            self._saved = self._read()[collection]
        except OSError:
            # Continue taking live measurements. A later flush must first read a valid file.
            self._saved = {}

    def _read(self):
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {**self.header, self.collection: {}}
        except (ValueError, RecursionError) as exc:
            raise OSError("用量文件无法读取，已保留原文件。") from exc
        if not isinstance(payload, dict) or not isinstance(payload.get(self.collection), dict):
            raise OSError("用量文件格式无法识别，已保留原文件。")
        if "version" in self.header and payload.get("version", self.header["version"]) != self.header["version"]:
            raise OSError("用量文件版本无法识别，已保留原文件。")
        return payload

    def get(self, key):
        return self._pending.get(key, self._saved.get(key))

    def items(self):
        if not self._pending:
            return self._saved.items()
        return (self._saved | self._pending).items()

    def retry_if_due(self):
        if self.write_failed and monotonic() >= self._next_attempt:
            self.flush()

    def awaiting_storage(self, key):
        return self.write_failed and key in self._pending

    def observe(self, key, row):
        first = self.get(key) is None
        self._pending[key] = row
        if monotonic() >= self._next_attempt or (first and not self.write_failed):
            self.flush()

    def flush(self):
        if not self._pending:
            return True
        self._next_attempt = monotonic() + 2.0
        try:
            payload = self._read()
            records = payload[self.collection]
            for key, observation in self._pending.items():
                previous = records.get(key, {})
                if not isinstance(previous, dict):
                    raise OSError("用量记录格式无法识别，已保留原记录。")
                records[key] = self.merge(previous, observation)
            write_json(self.path, payload)
        except OSError:
            self.write_failed = True
            return False
        self._saved = records
        self._pending.clear()
        self.write_failed = False
        return True

    def remove(self, key):
        # Unlike an observation, a session deletion needs durable confirmation.
        payload = self._read()
        records = payload[self.collection]
        if key in records:
            del records[key]
            write_json(self.path, payload)
        self._saved = records
        self._pending.pop(key, None)
        if not self._pending:
            self.write_failed = False
