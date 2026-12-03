"""Persistent daily totals from real Claude Code ``stream-json`` usage frames."""

from __future__ import annotations

import datetime as dt
import threading
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from usage_records import UsageRecords
from token_counters import TOKEN_FIELDS
from turn_usage import read_turn_usage, reconcile_usage, replace_usage


SOURCE = "claude-code-stream-json-local"


def extract_usage(event: Mapping[str, Any]) -> dict[str, int] | None:
    """Legacy daily import uses top-level totals, including per-model summaries."""
    observed = read_turn_usage(event, nested=False)
    if observed is None or not any(field in observed for field in TOKEN_FIELDS):
        return None
    return {field: observed.get(field, 0) for field in TOKEN_FIELDS}


def _default_clock() -> dt.datetime:
    return dt.datetime.now().astimezone()


def _offset_label(value: dt.timedelta | None) -> str:
    total_minutes = int((value or dt.timedelta()).total_seconds() // 60)
    sign = "+" if total_minutes >= 0 else "-"
    hours, minutes = divmod(abs(total_minutes), 60)
    return f"{sign}{hours:02d}:{minutes:02d}"


def _saved_run(run_id, raw):
    if not isinstance(raw, dict):
        return None
    try:
        day = str(raw.get("date") or "")
        dt.date.fromisoformat(day)
        mode = str(raw.get("mode") or "claude").strip().lower()
        counts = {field: max(0, int(raw.get(field) or 0)) for field in TOKEN_FIELDS}
        return {**raw, "run_id": str(run_id), "session_id": str(raw.get("session_id") or ""),
                "date": day, "mode": "viniper" if mode in {"viniper", "chat"} else "claude",
                "total_tokens": max(0, int(raw.get("total_tokens", sum(counts.values())))), **counts}
    except (TypeError, ValueError, OverflowError):
        return None


def _merge_run(saved, observed):
    prior = _saved_run(observed["run_id"], saved)
    if prior is None:
        return {**saved, **observed}
    usage = reconcile_usage(prior, observed)
    if all(prior.get(key) == value for key, value in usage.items()):
        return prior
    # The original local date belongs to the run even if its final receipt arrives after midnight.
    return {**replace_usage(prior, usage), "updated_at": observed["updated_at"]}


class DailyUsageLedger:
    """Run-keyed ledger that prevents cumulative frames from being double-counted."""

    def __init__(
        self,
        path: Path,
        *,
        clock: Callable[[], dt.datetime] | None = None,
        timezone: dt.tzinfo | None = None,
    ) -> None:
        self.path = Path(path)
        self._clock = clock or _default_clock
        self._timezone = timezone
        self._lock = threading.RLock()
        self._records = UsageRecords(self.path, "runs", header={"version": 1, "source": SOURCE}, merge=_merge_run)

    def _now(self) -> dt.datetime:
        value = self._clock()
        if not isinstance(value, dt.datetime):
            raise TypeError("daily usage clock must return datetime")
        if value.tzinfo is None:
            value = value.replace(tzinfo=self._timezone) if self._timezone else value.astimezone()
        elif self._timezone is not None:
            value = value.astimezone(self._timezone)
        return value

    def record_event(
        self,
        run_id: str,
        session_id: str,
        event: Mapping[str, Any],
        mode: str = "claude",
    ) -> dict[str, Any] | None:
        """Record one usage frame, retaining the per-field maximum for its run."""

        values = read_turn_usage(event, nested=mode == "viniper")
        if values is None:
            return None
        local_run_id = str(run_id or "").strip()
        if not local_run_id:
            raise ValueError("run_id is required")
        normalized_mode = str(mode or "claude").strip().lower()
        if normalized_mode not in {"viniper", "claude"}:
            normalized_mode = "claude"
        observed = self._now()
        observed_text = observed.isoformat()
        with self._lock:
            current = _saved_run(local_run_id, self._records.get(local_run_id))
            observed_run = {"run_id": local_run_id, "session_id": str(session_id or ""), "mode": normalized_mode,
                            "date": observed.date().isoformat(), "first_observed_at": observed_text,
                            "updated_at": observed_text, **reconcile_usage(None, values)}
            merged = _merge_run(current or {}, observed_run)
            if current != merged:
                self._records.observe(local_run_id, merged)
            return dict(merged)

    def flush(self):
        with self._lock:
            return self._records.flush()

    def daily(self, days: int = 14, mode: str | None = None) -> dict[str, Any]:
        """Return oldest-to-newest continuous local-date buckets, including zero days."""

        count = max(7, min(90, int(days)))
        now = self._now()
        first_day = now.date() - dt.timedelta(days=count - 1)
        buckets: dict[str, dict[str, Any]] = {}
        for index in range(count):
            day = (first_day + dt.timedelta(days=index)).isoformat()
            buckets[day] = {
                "date": day,
                **{field: 0 for field in TOKEN_FIELDS},
                "total_tokens": 0,
                "run_count": 0,
            }

        with self._lock:
            self._records.retry_if_due()
            pending = self._records.write_failed
            records = [row for key, raw in self._records.items() if (row := _saved_run(key, raw)) is not None]
        normalized_mode = str(mode or "").strip().lower()
        if normalized_mode not in {"viniper", "claude"}:
            normalized_mode = ""
        for record in records:
            if normalized_mode and str(record.get("mode") or "claude") != normalized_mode:
                continue
            bucket = buckets.get(str(record.get("date") or ""))
            if bucket is None:
                continue
            for field in TOKEN_FIELDS:
                bucket[field] += max(0, int(record.get(field) or 0))
            bucket["total_tokens"] += record["total_tokens"]
            bucket["run_count"] += 1

        totals = {
            field: sum(bucket[field] for bucket in buckets.values())
            for field in TOKEN_FIELDS
        }
        totals["total_tokens"] = sum(bucket["total_tokens"] for bucket in buckets.values())
        totals["run_count"] = sum(bucket["run_count"] for bucket in buckets.values())
        timezone_payload = {
            "name": now.tzname() or "local",
            "utc_offset": _offset_label(now.utcoffset()),
        }
        return {
            "source": "harness-runtime-local" if normalized_mode == "viniper" else SOURCE,
            "mode": normalized_mode or None,
            "timezone": timezone_payload,
            **({"storage_pending": True} if pending else {}),
            "days": list(buckets.values()),
            "totals": totals,
            "total_tokens": totals["total_tokens"],
            "run_count": totals["run_count"],
        }


__all__ = ["DailyUsageLedger", "SOURCE", "TOKEN_FIELDS", "extract_usage"]
