"""Dispatch the Harness scheduler through the same application run path as chat."""
import asyncio

from agent_run_coordinator import ActiveRunExists
from schedule_admissions import PENDING_STATES, ScheduleUnavailable, change_receipt


class ScheduleHost:
    def __init__(self, port, coordinator, stream, sessions, *, admissions=None):
        self.port, self.coordinator, self.stream, self.sessions = port, coordinator, stream, sessions
        self.admissions = admissions
        self.task = None
        self.last_error = ""
        self.stopping = asyncio.Event()
        self.tick_lock = asyncio.Lock()
        self.unconfirmed = {}

    async def snapshot(self, history_for=None):
        try:
            scope = {"history_scope":"by-schedule"} if history_for is None else {"history_for":history_for}
            result = await self.port.control("scheduler.snapshot", **scope)
            if not isinstance(result, dict) or not isinstance(result.get("definitions"), list) or not isinstance(result.get("history"), list):
                raise ScheduleUnavailable("定时任务目录读取不完整")
        except (OSError, RuntimeError) as exc:
            pending = self.admissions.pending() if self.admissions else []
            if not pending:
                raise ScheduleUnavailable("定时任务目录暂时无法读取") from exc
            return {"complete": False, "schedules": [self.admissions.preview(sid, entry, confirmed_absent=False)
                                                     for sid, _, entry in pending]}
        by_schedule = {}
        for entry in result.get("history", []):
            by_schedule.setdefault(entry["scheduleId"], []).append(entry)
        rows = {}
        for definition in result.get("definitions", []):
            if definition.get("status") == "deleted":
                continue
            history = by_schedule.get(definition["id"], [])
            last = history[0]["detail"] if history else ""
            rows[definition["id"]] = {**definition, "title": definition["name"], "cron": definition["schedule"].get("expression", ""),
                         "last_result": "目标会话已删除；任务已停用，请重新创建任务。" if definition.get("status") == "project-invalid" else last,
                         "history": history, "history_loaded": history_for is None or history_for == definition["id"],
                         "upcoming": result.get("previews", {}).get(definition["id"], [])}
        if self.admissions:
            recorded = {row["id"] for row in result["definitions"]}
            for sid, _, entry in self.admissions.pending():
                schedule_id = entry["id"]
                if schedule_id not in recorded:
                    rows[schedule_id] = self.admissions.preview(sid, entry)
                elif entry.get("withdraw") and schedule_id in rows:
                    rows[schedule_id]["status"] = "pending-removal"
        return {"complete": True, "schedules": list(rows.values()), "error": self.last_error}

    async def change(self, schedule_id, action, fields=None):
        if action == "retry-registration":
            row = await self.admissions.change_pending(schedule_id)
            if row is None:
                return {"changed": False}
            if row.get("status") in PENDING_STATES:
                raise ScheduleUnavailable("尚未确认登记，请检查模型配置和工作目录后重试。")
            return {"changed": row.get("status") != "deleted"}
        if action == "delete":
            row = await self.admissions.change_pending(schedule_id, remove=True)
            if row is not None:
                if row.get("status") != "deleted":
                    return {"changed": False, "removal_pending": True}
                return {"changed": True}
            reply = await self.port.control("scheduler.delete", id=schedule_id)
        elif action == "edit":
            try:
                reply = await self.port.control("scheduler.update", id=schedule_id, **fields)
            except RuntimeError as exc:
                raise ValueError(str(exc)) from exc
        elif action in {"pause", "resume"}:
            reply = await self.port.control("scheduler.toggle", id=schedule_id, enabled=action == "resume")
        else:
            raise ValueError("未知定时任务操作")
        return change_receipt(reply)

    def start(self):
        if self.task is not None and not self.task.done():
            return
        self.stopping = asyncio.Event()
        self.task = asyncio.create_task(self.loop())

    async def tick(self):
        async with self.tick_lock:
            if self.stopping.is_set():
                return
            first_error = await self.retry_receipts()
            result = await self.port.control("scheduler.claim")
            if not isinstance(result, dict) or not isinstance(result.get("due"), list):
                raise ScheduleUnavailable("定时任务领取回执不完整")
            for job in result["due"]:
                try:
                    await self.dispatch(job)
                except Exception as exc:
                    # Each due job has already been claimed by the Runtime.
                    if first_error is None:
                        first_error = exc
            if first_error is not None:
                raise first_error

    async def confirm(self, operation, **payload):
        claim = payload.get("claim_id")
        if claim:
            self.unconfirmed[claim] = (operation, payload)
        receipt = await self.port.control(operation, **payload)
        if not isinstance(receipt, dict) or receipt.get("ok") is not True:
            raise ScheduleUnavailable("定时任务派发回执不完整")
        if claim:
            self.unconfirmed.pop(claim, None)

    async def retry_receipts(self):
        first_error = None
        for operation, payload in list(self.unconfirmed.values()):
            try:
                await self.confirm(operation, **payload)
            except Exception as exc:
                if first_error is None:
                    first_error = exc
        return first_error

    async def dispatch(self, job):
        sid = job.get("native_session_id")
        session = self.sessions.get(sid)
        accepted, detail = False, "目标会话不存在，本次未执行。"
        if self.stopping.is_set():
            detail = "应用正在退出，本次未执行。"
        elif session and session.get("mode") == "viniper":
            try:
                self.coordinator.start_session_turn(sid, lambda: self.stream(sid, job["prompt"],
                    model=session.get("model"), permission_mode=session.get("permission_mode", "ask")),
                    session=session, options={"selected_skills": [], "task_mode": "execute"},
                    metadata={"mode": "viniper", "schedule_id": job["id"], "permission_mode": session.get("permission_mode", "ask")})
            except ActiveRunExists:
                await self.confirm("scheduler.defer", id=job["id"], claim_id=job.get("claimId"))
                return
            except Exception:
                detail = "任务启动失败，本次未执行。"
            else:
                accepted, detail = True, "已开始执行；在会话中查看结果或处理权限请求。"
        await self.confirm("scheduler.record", id=job["id"], claim_id=job.get("claimId"), accepted=accepted, detail=detail)

    async def loop(self):
        if self.admissions:
            try:
                await self.admissions.recover(self.stopping)
            except (OSError, RuntimeError) as exc:
                self.last_error = str(exc)
        while not self.stopping.is_set():
            try:
                await asyncio.wait_for(self.stopping.wait(), timeout=10)
                return
            except asyncio.TimeoutError:
                pass
            try:
                await self.tick()
                self.last_error = ""
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.last_error = str(exc)

    async def shutdown(self):
        self.stopping.set()
        if self.task:
            await self.task
        # Direct ticks and the poller both own their claim until each outcome is recorded.
        async with self.tick_lock:
            error = await self.retry_receipts()
            if error is not None:
                self.last_error = str(error)
