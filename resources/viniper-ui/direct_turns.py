"""Admit a desktop submission against its durable user entry and publish its uploads."""
from pathlib import Path
import time
import uuid

from attachment_store import attachment_message_items
from live_assistant_transcript import finish_unanswered_turn


def user_turn_message(session_id, text, attachments, *, queue_item_id=""):
    timestamp = time.time()
    entry = {"role": "user", "content": text, "created_at": timestamp, "updated_at": timestamp}
    if attachments:
        entry["attachments"] = attachment_message_items(attachments, session_id)
    if queue_item_id:
        entry["queue_item_id"] = queue_item_id
    return entry


class DirectTurns:
    def __init__(self, sessions, store, staging):
        self.sessions = sessions
        self.store = store
        self.staging = staging

    def start(self, coordinator, sid, text, raw_files, *, options, metadata, producer):
        session = self.sessions[sid]
        key = uuid.uuid4().hex[:24] if raw_files else ""
        files = self.staging.prepare(key, sid, raw_files) if key else []
        entry = user_turn_message(sid, text, files)
        if key:
            entry["attachment_submission_id"] = key
        admission = dict(options, messages=[*session.get("messages", []), entry],
                         last_run_status="running", updated=entry["created_at"])

        def settle(status):
            if self.sessions.get(sid) is session and session.get("messages") and session["messages"][-1] is entry:
                finished = finish_unanswered_turn(session, status, timestamp=time.time())
                if finished is not None:
                    self.store.commit_record(self.sessions, sid, finished)

        try:
            return coordinator.start_session_turn(sid, lambda: producer(files, entry), session=session,
                options=admission, metadata=metadata, save_options=lambda: self.store.commit_record(self.sessions, sid, session),
                on_terminal=settle)
        except BaseException:
            if files:
                self.recover()
            raise

    def publish(self, sid, entry, files):
        if files:
            self.staging.finish(entry["attachment_submission_id"], {"id": entry["attachment_submission_id"],
                                "session_id": sid, "attachments": files})

    def recover(self, filename=None):
        if not self.staging.has_pending(filename):
            return
        pending = set(self.staging.pending_ids())
        owners = {}
        for sid, session in self.store.confirmed_records().items():
            messages = session.get("messages", [])
            if not isinstance(messages, list):
                raise OSError("无法核对会话中的附件")
            for message in messages:
                key = message.get("attachment_submission_id") if isinstance(message, dict) else None
                if not isinstance(key, str) or key not in pending:
                    continue
                if message.get("role") != "user" or key in owners:
                    raise OSError("会话附件归属不明确")
                items = message.get("attachments")
                if not isinstance(items, list) or not all(isinstance(item, dict) and isinstance(item.get("path"), str)
                                                          and isinstance(item.get("size"), int) for item in items):
                    raise OSError("已保存的会话附件记录不完整")
                owners[key] = {"id": key, "session_id": sid,
                               "attachments": [dict(item, filename=Path(item["path"]).name) for item in items]}
        for key in pending:
            self.staging.finish(key, owners.get(key))
