"""Public session rows and detail views built from one native run and context snapshot."""
import re
from typing import Any

from discussion import room_members


def session_sort_key(item: tuple[str, dict[str, Any]]) -> tuple[int, float, float, str]:
    """Return the deterministic order for the session list."""
    session_id, session = item
    return (
        0 if bool(session.get("pinned")) else 1,
        -float(session.get("updated", session.get("created", 0)) or 0),
        float(session.get("created", 0) or 0),
        str(session_id),
    )


def session_preview(session):
    """One line of visible conversation for the sidebar, including older sessions."""
    latest_answer = True
    for message in reversed(session.get("messages") or []):
        role = message.get("role")
        if role not in ("assistant", "user") or (role == "assistant" and not latest_answer):
            continue
        if role == "assistant":
            latest_answer = False
        text = message.get("content")
        if isinstance(text, str):
            for line in text[:640].splitlines():
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith(("```", "|", "$$", "\\")):
                    break
                if role == "assistant" and (line in ("由", "解", "解：") or line.endswith(("：", ":")) or re.fullmatch(r"\*\*[^*]+\*\*", line)):
                    continue
                line = re.sub(r"\*\*|__", "", line)
                line = re.sub(r"\bsk-[\w-]{12,}", "••••", line)
                return " ".join(line.split())[:90]
        if message.get("attachments"):
            return "附件"
    return ""


def context_revision(session: dict[str, Any]) -> str:
    """Return a monotonic-enough revision without reading message contents."""
    updated = float(session.get("updated") or session.get("created") or 0)
    message_count = len(session.get("messages", []))
    claude_session_id = str(session.get("claude_session_id") or "")
    return f"{updated:.6f}:{message_count}:{claude_session_id}"


def session_runtime_state(session, snapshot):
    if snapshot and snapshot.get("active"):
        return "waiting_input" if snapshot.get("pending_interaction") else "running"
    if session and session.get("last_run_status") == "failed": return "failed"
    return "completed_unread" if session and session.get("unread") else "idle"


def session_view(sid, session, *, run, usage, model, detail=False, default_workdir=""):
    messages = session.get("messages", [])
    discussion = session.get("discussion") is True
    fields = {
        "mode": usage["mode"], "discussion": discussion,
        "members": room_members(session, model) if discussion else None,
        "pinned": bool(session.get("pinned")), "unread": bool(session.get("unread")),
        "updated": session.get("updated", session.get("created", 0)),
        "runtime_state": session_runtime_state(session, run),
        "pending_interaction": run.get("pending_interaction") if run and run.get("active") else None,
        "active_run": run, "revision": context_revision(session), "context_usage": usage,
        "permission_mode": str(session.get("permission_mode") or "ask"),
        "task_mode": session.get("task_mode", "execute"), "reasoning": session.get("reasoning"),
        "local_reasoning_preference": session.get("local_reasoning_preference"), "model": model,
    }
    if detail:
        return {**fields, "session_id": sid, "name": session.get("name", ""),
                "workdir": session.get("workdir", default_workdir), "messages": messages,
                "message_count": len(messages), "native_runtime": session.get("native_runtime", {}),
                "native_terminal_sync": session.get("native_terminal_sync")}
    return {**fields, "id": sid, "name": session.get("name") or sid, "workdir": session.get("workdir") or "",
            "count": len(messages), "created": session.get("created", 0), "preview": session_preview(session)}
