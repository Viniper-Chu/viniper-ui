"""One assistant message's ordered transcript and accumulated thinking time."""

import copy
import time
from collections.abc import Callable
from typing import Any


class LiveAssistantTranscript:
    def __init__(self, started_at: float, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._started_at = started_at
        self._thinking_since: float | None = None
        self._thinking_duration = 0.0
        self.text = ""
        self.reasoning = ""
        self._segments: list[dict[str, Any]] = []

    @property
    def thinking(self) -> bool:
        return self._thinking_since is not None

    def begin_thinking(self) -> None:
        if self._thinking_since is None:
            self._thinking_since = self._clock()

    def finish_thinking(self) -> int:
        if self._thinking_since is not None:
            self._thinking_duration += max(0.0, self._clock() - self._thinking_since)
            self._thinking_since = None
        return self.thinking_seconds()

    def thinking_seconds(self) -> int:
        active = 0.0 if self._thinking_since is None else max(0.0, self._clock() - self._thinking_since)
        return max(0, round(self._thinking_duration + active))

    def append(self, kind: str, content: str) -> None:
        if not content:
            return
        if kind == "thinking":
            self.reasoning += content
        elif kind == "text":
            self.text += content
        else:
            raise ValueError(f"Unknown transcript text kind: {kind}")
        if self._segments and self._segments[-1].get("type") == kind:
            self._segments[-1]["content"] = str(self._segments[-1].get("content") or "") + content
        else:
            self._segments.append({"type": kind, "content": content})

    def add_event(self, segment: dict[str, Any]) -> None:
        if segment.get("type") in {"turn_diff", "plan_timeline"}:
            # A plan or diff updates its original row without moving later output.
            for i in range(len(self._segments) - 1, -1, -1):
                previous = self._segments[i]
                if previous.get("type") == segment["type"] and str(previous.get("run_id") or "") == segment["run_id"]:
                    self._segments[i] = segment
                    return
        self._segments.append(segment)

    def stop_pending_tools(self, status: str) -> None:
        completed_calls = {str(item.get("call_id") or item.get("tool_id") or "")
                           for item in self._segments if item.get("type") == "tool_result"}
        for item in self._segments:
            call_id = str(item.get("call_id") or item.get("tool_id") or "")
            if (item.get("type") == "tool_start" and call_id and call_id not in completed_calls
                    and item.get("status") in {None, "", "running", "pending", "waiting"}):
                # A terminal run cannot retain a spinning tool card.
                # Keep the absent result absent; record only its stop state.
                item["status"] = status

    def project(self, message: dict[str, Any], *, model: str, planned: bool, usage: dict, timestamp: float) -> None:
        message.update(content=self.text, thinking=self.reasoning, model=model,
                       segments=list(self._segments), elapsed_seconds=max(0, round(self._clock() - self._started_at)),
                       planned=planned, updated_at=timestamp)
        if usage:
            message["turn_usage"] = dict(usage)
        elapsed = self.thinking_seconds()
        if elapsed > 0:
            message["thinking_elapsed_seconds"] = elapsed
        else:
            message.pop("thinking_elapsed_seconds", None)


def finalize_transcript_segments(segments: Any) -> list[dict[str, Any]]:
    """Persist completed activity/text and a stable, non-running thinking trace."""
    if not isinstance(segments, list):
        return []
    finalized: list[dict[str, Any]] = []
    for source in segments:
        if not isinstance(source, dict):
            continue
        segment = copy.deepcopy(source)
        if str(segment.get("type") or "") == "thinking":
            content = str(segment.get("content") or "").strip()
            if not content and not segment.get("images"):
                continue
            # A completed transcript may be expanded by the user, but it must
            # never reappear as an active/running thought after reload.
            segment["activeThinking"] = False
            segment.pop("startedAt", None)
        finalized.append(segment)
    return finalized


def finish_unanswered_turn(session, status, *, restarted=False, timestamp):
    """Project an admitted input whose producer stopped before its first assistant message."""
    messages = session.get("messages", [])
    if (session.get("last_run_status") != "running" or not messages or not isinstance(messages[-1], dict)
            or messages[-1].get("role") != "user"):
        return None
    result = dict(session, last_run_status=status, unread=True, updated=timestamp)
    if status == "completed":
        return result
    if status == "cancelled":
        text, flags = "本轮已停止。", {"cancelled": True}
    elif restarted:
        text, flags = "应用在生成回复前重新启动，原消息已保留。", {"error": "backend_restarted", "retryable": True}
    else:
        text, flags = "本轮在生成回复前结束，可重新发送。", {"error": "run_failed", "retryable": True}
    result["messages"] = [*messages, {"role": "assistant", "content": text, "created_at": timestamp,
                         "updated_at": timestamp, "segments": [{"type": "text", "content": text}], **flags}]
    return result
