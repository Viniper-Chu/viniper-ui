"""Coordinate a native catalogue decision with the exact Harness owner and its local files."""
from __future__ import annotations

import uuid


class RemovalRefused(RuntimeError):
    pass


async def commit_native_removal(sid, sessions, store, port):
    ticket = str(uuid.uuid4())
    published = False
    try:
        try:
            receipt = await port.prepare_session_deletion(sid, ticket)
        except (RuntimeError, OSError) as exc:
            raise RemovalRefused(str(exc)) from exc
        store.commit_record(sessions, sid, None, removal=receipt)
        published = True
    finally:
        if not published:
            try:
                await port.abort_session_deletion(sid, ticket)
            except (OSError, RuntimeError):
                # A surviving removal receipt is aborted when the catalogue owner reopens.
                pass


async def finish_native_removals(sessions, store, port, finish_local, *, only=None) -> None:
    errors = []
    for sid, receipt in store.pending_removals(only).items():
        try:
            if receipt is not None:
                if sid in sessions:
                    await port.abort_session_deletion(sid, receipt["ticket"])
                else:
                    await port.delete_session(sid, receipt)
            await finish_local(sid, receipt)
        except (OSError, RuntimeError) as exc:
            errors.append(exc)
    if errors:
        raise OSError("会话关联数据尚未完成清理。") from errors[0]
