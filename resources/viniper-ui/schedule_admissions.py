"""Publish a durable desktop owner before enabling a schedule in the Harness."""
import asyncio
from weakref import WeakValueDictionary


class ScheduleUnavailable(RuntimeError):
    pass


def change_receipt(reply):
    if not isinstance(reply, dict) or not isinstance(reply.get("changed"), bool):
        raise ScheduleUnavailable("定时任务变更回执不完整")
    return reply


PENDING_STATES = {"pending-registration", "registration-unknown", "pending-removal"}


class ScheduleAdmissions:
    def __init__(self, port, sessions, commit, new_session, route):
        self.port, self.sessions, self.commit = port, sessions, commit
        self.new_session, self.route = new_session, route
        self._locks = WeakValueDictionary()

    def owner_lock(self, sid):
        return self._locks.setdefault(sid, asyncio.Lock())

    def pending(self):
        return [(sid, key, entry) for sid, row in self.sessions.items() if row.get("mode") == "viniper"
                for key, entry in row.get("schedule_submissions", {}).items()]

    @staticmethod
    def preview(sid, entry, *, confirmed_absent=True):
        status = "pending-registration" if confirmed_absent else "registration-unknown"
        return {"id": entry["id"], "title": entry["title"], "name": entry["title"], "prompt": entry["prompt"],
                "native_session_id": sid, "cron": entry["cron"], "schedule": {"kind": "cron",
                "expression": entry["cron"], "timeZone": entry["time_zone"]},
                "enabled": False if confirmed_absent else None,
                "status": "pending-removal" if entry.get("withdraw") else status}

    def finish(self, sid, key):
        row = self.sessions[sid]
        pending = dict(row.get("schedule_submissions", {}))
        if key not in pending:
            return
        del pending[key]
        changed = dict(row)
        if pending:
            changed["schedule_submissions"] = pending
        else:
            changed.pop("schedule_submissions", None)
        try:
            self.commit(sid, changed)
        except OSError:
            pass  # A confirmed operation can retire its durable receipt on the next visit.

    async def settle(self, sid, key, entry):
        if entry.get("withdraw"):
            try:
                reply = await self.port.control("scheduler.delete", id=entry["id"], native_session_id=sid, submission_id=key)
                change_receipt(reply)
            except (OSError, RuntimeError):
                return self.preview(sid, entry, confirmed_absent=False)
            self.finish(sid, key)
            return {"id": entry["id"], "status": "deleted"}
        request = {field: entry[field] for field in ("title", "prompt", "cron", "time_zone")}
        args = dict(request, native_session_id=sid, submission_id=key)
        try:
            reply = await self.port.control("scheduler.create", session=self.route(sid, self.sessions[sid]), **args)
            result = reply.get("schedule") if isinstance(reply, dict) else None
            if not isinstance(result, dict) or result.get("id") != entry["id"]:
                raise ScheduleUnavailable("定时任务创建回执不完整")
        except (OSError, RuntimeError):
            try:
                checked = await self.port.control("scheduler.prepare", **args)
            except (OSError, RuntimeError):
                checked = None
            result = checked.get("schedule") if isinstance(checked, dict) else None
            if not isinstance(result, dict) or result.get("id") != entry["id"]:
                absent = isinstance(checked, dict) and checked.get("id") == entry["id"] and "schedule" in checked and checked["schedule"] is None
                return self.preview(sid, entry, confirmed_absent=absent)
        self.finish(sid, key)
        return result

    async def create(self, sid, key, draft, options, *, execution_workdir, existing_required):
        async with self.owner_lock(sid):
            row = self.sessions.get(sid)
            if row is None and existing_required:
                raise KeyError(sid)
            pending = (row or {}).get("schedule_submissions", {})
            if key in pending:
                return await self.settle(sid, key, pending[key])
            try:
                checked = await self.port.control("scheduler.prepare", native_session_id=sid, submission_id=key,
                                                  workdir=execution_workdir, **draft)
            except RuntimeError as exc:
                raise ValueError(str(exc)) from exc
            if not isinstance(checked, dict) or not checked.get("id") or "schedule" not in checked:
                raise ScheduleUnavailable("无法确认定时任务，请重试")
            if checked["schedule"] is not None:
                if isinstance(checked["schedule"], dict) and checked["schedule"].get("status") == "deleted":
                    raise ValueError("原定时任务已移除，请重新创建。")
                if not isinstance(checked["schedule"], dict) or checked["schedule"].get("id") != checked["id"] or row is None:
                    raise ScheduleUnavailable("定时任务回执与会话不一致")
                return checked["schedule"]

            entry = dict(draft, id=checked["id"])
            row = row if row is not None else self.new_session(sid)
            try:
                self.commit(sid, dict(row, **options, schedule_submissions={**row.get("schedule_submissions", {}), key:entry}))
            except OSError as exc:
                raise ScheduleUnavailable("会话和创建请求未能确认，请重试。") from exc
            return await self.settle(sid, key, entry)

    async def change_pending(self, schedule_id, *, remove=False):
        for sid, key, entry in self.pending():
            if entry["id"] != schedule_id:
                continue
            async with self.owner_lock(sid):
                row = self.sessions.get(sid, {})
                pending = row.get("schedule_submissions", {})
                if key not in pending:
                    return None
                entry = pending[key]
                if remove and not entry.get("withdraw"):
                    entry = dict(entry, withdraw=True)
                    try:
                        self.commit(sid, dict(row, schedule_submissions={**pending, key:entry}))
                    except OSError as exc:
                        raise ScheduleUnavailable("移除请求未能确认，请重试。") from exc
                return await self.settle(sid, key, entry)
        return None

    async def recover(self, stopping):
        for sid, key, entry in self.pending():
            if stopping.is_set():
                break
            async with self.owner_lock(sid):
                current = self.sessions.get(sid, {}).get("schedule_submissions", {}).get(key)
                if current:
                    await self.settle(sid, key, current)
