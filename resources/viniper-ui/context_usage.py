"""Current model-window observations owned by the native desktop session."""

from __future__ import annotations

import threading
import time
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any, Mapping

from usage_records import UsageRecords
from token_counters import has_token_counts, nonnegative_integer, token_counts


CONTEXT_LIMIT_KEYS = ("context_window_size", "contextWindowSize", "context_limit", "contextLimit")


def _usage_from_event(event: Mapping[str, Any]) -> tuple[Mapping[str, Any] | None, Mapping[str, Any] | None]:
    """Return the real current-window usage and its optional context metadata."""
    context_window = event.get("context_window") if isinstance(event.get("context_window"), Mapping) else None
    event_usage = event.get("usage") if isinstance(event.get("usage"), Mapping) else None
    if context_window is None and event_usage is not None:
        candidate = event_usage.get("context_window")
        context_window = candidate if isinstance(candidate, Mapping) else None
    if context_window is not None:
        current_usage = context_window.get("current_usage")
        if isinstance(current_usage, Mapping) and has_token_counts(current_usage):
            return current_usage, context_window

    message = event.get("message") if isinstance(event.get("message"), Mapping) else None
    message_usage = message.get("usage") if message is not None and isinstance(message.get("usage"), Mapping) else None
    if message_usage is not None and has_token_counts(message_usage):
        return message_usage, context_window
    return None, context_window


@dataclass(frozen=True)
class ContextUsageSnapshot:
    session_id: str
    used_tokens: int
    context_limit: int
    ratio: float
    source: str
    updated_at: float
    model: str
    effective_context_window: int = 0
    input_tokens: int = 0
    cache_creation_input_tokens: int = 0
    cache_read_input_tokens: int = 0
    output_tokens: int = 0
    compacting: bool = False
    provider: str = ""
    max_output_tokens: int = 0
    effective_auto_compact_threshold: float | None = None

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


class ContextUsageLedger:
    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._lock = threading.RLock()
        self._records = UsageRecords(self.path, "sessions")

    def _current(self, session_id):
        value = self._records.get(session_id)
        if not isinstance(value, dict):
            return None
        try:
            return ContextUsageSnapshot(
                session_id=str(session_id),
                used_tokens=max(0, int(value.get("used_tokens") or 0)),
                context_limit=max(0, int(value.get("context_limit") or 0)),
                effective_context_window=max(0, int(value.get("effective_context_window") or value.get("context_limit") or 0)),
                ratio=max(0.0, min(1.0, float(value.get("ratio") or 0))),
                source=str(value.get("source") or "unavailable"),
                updated_at=float(value.get("updated_at") or 0),
                model=str(value.get("model") or ""),
                input_tokens=max(0, int(value.get("input_tokens") or 0)),
                cache_creation_input_tokens=max(0, int(value.get("cache_creation_input_tokens") or 0)),
                cache_read_input_tokens=max(0, int(value.get("cache_read_input_tokens") or 0)),
                output_tokens=max(0, int(value.get("output_tokens") or 0)),
                compacting=bool(value.get("compacting")),
                provider=str(value.get("provider") or ""),
                max_output_tokens=nonnegative_integer(value, ("max_output_tokens",)),
                effective_auto_compact_threshold=value.get("effective_auto_compact_threshold"),
            )
        except (TypeError, ValueError, OverflowError):
            return None

    def _observe(self, snapshot):
        self._records.observe(snapshot.session_id, snapshot.as_dict())
        return snapshot

    def flush(self):
        with self._lock:
            return self._records.flush()

    def get(self, session_id: str, *, model: str = "", context_limit: int | None = None, provider: str = "") -> ContextUsageSnapshot:
        with self._lock:
            self._records.retry_if_due()
            current = self._current(str(session_id))
            if current is not None:
                requested_model = str(model or "").strip()
                requested_limit = (
                    max(0, int(context_limit or 0))
                    if context_limit is not None
                    else current.context_limit
                )
                # A count from another model can only estimate the new tokenizer's input.
                changed_model = bool(requested_model and requested_model != current.model)
                changed_provider = bool(provider and current.provider and provider != current.provider)
                if (
                    changed_provider or changed_model
                    or (context_limit is not None and requested_limit != current.context_limit)
                ):
                    effective_window = requested_limit
                    ratio = (
                        min(current.used_tokens / effective_window, 1.0)
                        if effective_window
                        else 0.0
                    )
                    return replace(
                        current,
                        source=("estimated" if current.source == "real" and (changed_model or changed_provider) else current.source),
                        model=requested_model or current.model, provider="", max_output_tokens=0, effective_auto_compact_threshold=None,
                        context_limit=requested_limit,
                        effective_context_window=effective_window,
                        ratio=ratio,
                    )
                return current
        requested_limit = max(0, int(context_limit or 0)) if context_limit is not None else 0
        return ContextUsageSnapshot(
            session_id=str(session_id),
            used_tokens=0,
            context_limit=requested_limit,
            effective_context_window=requested_limit,
            ratio=0.0,
            source="unavailable",
            updated_at=0.0,
            model=str(model or ""),
        )

    def describe(self, session_id: str, *, model: str = "", context_limit: int | None = None, provider: str = ""):
        with self._lock:
            return self._describe(self.get(session_id, model=model, context_limit=context_limit, provider=provider))

    def _describe(self, snapshot):
        result = snapshot.as_dict()
        if not snapshot.provider:
            for field in ("provider", "max_output_tokens", "effective_auto_compact_threshold"):
                result.pop(field)
        if self._records.awaiting_storage(snapshot.session_id):
            result["storage_pending"] = True
        return result

    def update_from_event(
        self,
        session_id: str,
        event: Mapping[str, Any],
        *,
        model: str,
        fallback_limit: int,
    ) -> ContextUsageSnapshot | None:
        usage, context_window = _usage_from_event(event)
        if usage is None:
            return None
        message = event.get("message") if isinstance(event.get("message"), Mapping) else {}
        selected_model = str(model or event.get("model") or message.get("model") or "")
        values = token_counts(usage)
        used_tokens = (
            values["input_tokens"]
            + values["cache_creation_input_tokens"]
            + values["cache_read_input_tokens"]
        )
        context_limit = nonnegative_integer(context_window or {}, CONTEXT_LIMIT_KEYS, max(0, int(fallback_limit or 0)))
        if not context_limit:
            context_limit = max(0, int(fallback_limit or 0))
        return self._measure(session_id, selected_model, context_limit, used_tokens, values)

    def record_budget(self, session_id: str, event: Mapping[str, Any], *, model: str, provider: str = "",
                      compact_threshold: float | None = None) -> dict[str, Any] | None:
        used, limit = event.get("input_tokens"), event.get("context_tokens")
        # These values cross a JavaScript JSON boundary. Absent or malformed counts
        # cannot certify an empty input and must not interrupt an otherwise valid turn.
        if type(used) is not int or type(limit) is not int or not (0 <= used <= 2**53 - 1 and 0 < limit <= 2**53 - 1):
            return None
        with self._lock:
            snapshot = self._measure(session_id, model, limit, used, {
                "input_tokens": used, "provider": provider, "effective_auto_compact_threshold": compact_threshold,
                "max_output_tokens": nonnegative_integer(event, ("output_reserved",)),
            })
            return self._describe(snapshot)

    def _measure(self, session_id, model, context_limit, used_tokens, values):
        ratio = min(used_tokens / context_limit, 1.0) if context_limit else 0.0
        snapshot = ContextUsageSnapshot(
            session_id=str(session_id),
            used_tokens=used_tokens,
            context_limit=context_limit,
            effective_context_window=context_limit,
            ratio=ratio,
            source="real",
            updated_at=time.time(),
            model=model,
            compacting=False,
            **values,
        )
        with self._lock:
            return self._observe(snapshot)

    def mark_compact_boundary(
        self,
        session_id: str,
        event: Mapping[str, Any],
        *,
        model: str,
        fallback_limit: int,
    ) -> ContextUsageSnapshot:
        with self._lock:
            current = self._current(str(session_id))
            limit = current.context_limit if current is not None else max(0, int(fallback_limit or 0))
            snapshot = ContextUsageSnapshot(
                session_id=str(session_id),
                used_tokens=current.used_tokens if current is not None else 0,
                context_limit=limit,
                effective_context_window=(current.effective_context_window if current is not None else limit) or limit,
                ratio=current.ratio if current is not None else 0.0,
                source=current.source if current is not None else "unavailable",
                updated_at=time.time(),
                model=str(model or (current.model if current is not None else "")),
                input_tokens=current.input_tokens if current is not None else 0,
                cache_creation_input_tokens=current.cache_creation_input_tokens if current is not None else 0,
                cache_read_input_tokens=current.cache_read_input_tokens if current is not None else 0,
                output_tokens=current.output_tokens if current is not None else 0,
                compacting=True,
            )
            return self._observe(snapshot)

    def record_estimate(
        self,
        session_id: str,
        used_tokens: int,
        *,
        model: str,
        context_limit: int,
    ) -> ContextUsageSnapshot:
        with self._lock:
            current = self._current(str(session_id))
            if current is not None and current.source == "real" and current.model == str(model):
                return current
            limit = max(0, int(context_limit or 0))
            used = max(0, int(used_tokens or 0))
            snapshot = ContextUsageSnapshot(
                session_id=str(session_id),
                used_tokens=used,
                context_limit=limit,
                effective_context_window=limit,
                ratio=min(used / limit, 1.0) if limit else 0.0,
                source="estimated",
                updated_at=time.time(),
                model=str(model or ""),
            )
            return self._observe(snapshot)

    def remove(self, session_id: str) -> None:
        with self._lock:
            self._records.remove(str(session_id))


__all__ = ["ContextUsageLedger", "ContextUsageSnapshot"]
