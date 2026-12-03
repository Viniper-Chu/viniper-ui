"""Bounded, session-owned goals over the same run coordinator as normal chat.

The Harness settings store owns durable goal state. A goal never starts a second
run in a busy conversation, and an answer without tool progress cannot spin an
unbounded continuation loop.
"""
from __future__ import annotations

import asyncio
import copy
import json
from contextlib import asynccontextmanager
import time
import uuid

from agent_run_coordinator import ActiveRunExists

DONE = "[VINIPER_GOAL_DONE]"
CONTINUE = "[VINIPER_GOAL_CONTINUE]"

DEFAULT_TURNS = 12
MAX_INITIAL_TURNS = 100


class GoalCatalogError(RuntimeError):
    pass


def load_legacy_goals(path, model_for, permission_for, app_title):
    """Read the old JSON snapshot only while SQLite has no goal catalogue."""
    try:
        try:
            rows = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        if not isinstance(rows, dict):
            raise ValueError("invalid catalogue")
        goals = {}
        for key, raw in rows.items():
            if not isinstance(raw, dict):
                raise ValueError("invalid record")
            status = str(raw.get("status") or "paused")
            if status not in {"active", "running", "paused", "waiting", "blocked", "failed", "completed", "complete", "budget_limited"}:
                status = "paused"
            goal = {
                "id": str(raw.get("id") or key), "session_id": str(raw.get("session_id") or ""),
                "title": str(raw.get("title") or "目标任务"), "prompt": str(raw.get("prompt") or ""),
                "status": status, "model": model_for(str(raw.get("model") or "")),
                "permission_mode": permission_for(str(raw.get("permission_mode") or "")),
                "turn_count": max(0, int(raw.get("turn_count") or 0)),
                "max_turns": min(MAX_INITIAL_TURNS, max(1, int(raw.get("max_turns") or DEFAULT_TURNS))),
                "created": float(raw.get("created") or time.time()), "updated": float(raw.get("updated") or time.time()),
                "last_run": float(raw.get("last_run") or 0), "last_output": str(raw.get("last_output") or ""),
                "last_error": str(raw.get("last_error") or ""), "current_step": str(raw.get("current_step") or ""),
            }
            if status == "running":
                goal["last_error"] = f"{app_title} restarted while this goal was running."
            for name in ("attachments", "skills", "reasoning"):
                if name in raw:
                    goal[name] = raw[name]
            goals[key] = goal
        return goals
    except (OSError, TypeError, ValueError, OverflowError) as exc:
        raise GoalCatalogError("旧目标目录无法完整读取，原文件已保留。") from exc


class GoalService:
    def __init__(self, *, port, coordinator, stream, session, save_sessions, load_legacy=dict, attachments=None):
        self.attachments = attachments
        self.port = port
        self.coordinator = coordinator
        self.stream = stream
        self.session = session
        self.save_sessions = save_sessions
        self.load_legacy = load_legacy
        self.items = None
        self.tasks = {}
        self.lock = asyncio.Lock()
        self.closing = False
        self.pending_results = {}
        self.unconfirmed_write = None

    async def read_catalog(self):
        reply = await self.port.control("goals.load")
        if not isinstance(reply, dict) or "goals" not in reply:
            raise GoalCatalogError("目标目录读取不完整")
        rows = reply["goals"]
        if rows is not None and (not isinstance(rows, dict) or not all(isinstance(goal, dict) for goal in rows.values())):
            raise GoalCatalogError("目标目录格式无效")
        return rows

    async def stored_attachment_owners(self):
        # A session may be deleted while a goal admission is waiting for its storage receipt.
        async with self.catalog_lock():
            rows = await self.read_catalog()
            owners = self.load_legacy() if rows is None else rows
            if self.attachments:
                self.attachments.recover(owners)
            return [(goal.get("session_id"), goal["attachments"]) for goal in owners.values() if goal.get("attachments")]

    async def initialize(self):
        if self.items is not None and self.unconfirmed_write is None:
            return
        async with self.catalog_lock():
            if self.items is not None:
                return
            loaded = await self.read_catalog()
            items = self.load_legacy() if loaded is None else copy.deepcopy(loaded)
            if self.attachments:
                self.attachments.recover(items)
            for goal in items.values():
                prior = goal.get("status")
                goal["status"] = {"running": "paused", "active": "paused", "waiting": "blocked",
                                  "failed": "blocked", "completed": "complete"}.get(prior, prior or "paused")
                if goal["status"] == "paused" and (prior != "paused" or not goal.get("current_step")):
                    goal["current_step"] = "已暂停；继续后从现有结果推进。"
            if items != loaded:
                await self.commit(items)
            else:
                self.items = items

    async def confirm_write(self, *, recovering):
        candidate, attachment_goal = self.unconfirmed_write
        rows = await self.read_catalog()
        committed = candidate == rows
        if attachment_goal:
            self.attachments.finish(attachment_goal, (rows or {}).get(attachment_goal))
        if rows is not None or self.items is not None:
            self.items = rows or {}
        if committed:
            for gid, result in list(self.pending_results.items()):
                if candidate.get(gid) == result:
                    del self.pending_results[gid]
        if recovering:
            # Admission whose acknowledgement was lost never started its supervisor.
            for gid, goal in (rows or {}).items():
                task = self.tasks.get(gid)
                if goal["status"] == "active" and (task is None or task.done()):
                    self.pending_results.setdefault(gid, dict(goal, status="paused", current_step="目标已暂停，可继续执行。"))
        self.unconfirmed_write = None
        return committed

    @asynccontextmanager
    async def catalog_lock(self):
        async with self.lock:
            if self.unconfirmed_write is not None:
                await self.confirm_write(recovering=True)
            yield

    async def commit(self, items, *, attachment_goal=None):
        # Called under the catalogue lock. Only acknowledged rows become observable.
        saved = {**items, **self.pending_results} if self.pending_results else items
        try:
            reply = await self.port.control("goals.save", goals=saved)
            if not isinstance(reply, dict) or reply.get("saved") is not True:
                raise GoalCatalogError("目标保存回执不完整")
            if attachment_goal:
                self.attachments.finish(attachment_goal, saved[attachment_goal])
        except asyncio.CancelledError:
            self.unconfirmed_write = (saved, attachment_goal)
            raise
        except Exception:
            self.unconfirmed_write = (saved, attachment_goal)
            if not await self.confirm_write(recovering=False):
                raise
        self.items = saved
        self.pending_results.clear()

    async def put(self, goal):
        await self.commit({**self.items, goal["id"]: goal})

    @asynccontextmanager
    async def edit_catalog(self):
        await self.initialize()
        async with self.catalog_lock():
            if self.closing:
                raise ValueError("目标服务正在关闭")
            if self.pending_results:
                await self.commit(self.items)
            yield

    async def save_outcome(self, result):
        # A tool has already run. Retry only its receipt, never the work that produced it.
        try:
            await self.put(result)
        except Exception:
            if result["status"] == "active":
                result = dict(result, status="paused", current_step="本轮工作已结束，可以继续下一轮。")
            self.pending_results[result["id"]] = result
            return False
        return True

    async def create(self, body):
        sid, prompt = str(body.get("session_id") or ""), str(body.get("prompt") or "").strip()
        if not sid or not prompt:
            raise ValueError("目标需要所属会话和明确的任务内容")
        async with self.edit_catalog():
            session = self.session(sid)
            if any(g["session_id"] == sid and g["status"] != "complete" for g in self.items.values()):
                raise ValueError("此会话已有目标，请先完成或移除它")
            now = time.time()
            goal = {"id": uuid.uuid4().hex[:12], "session_id": sid, "prompt": prompt,
                    "title": str(body.get("title") or prompt)[:160], "status": "paused",
                    "reasoning": str(body.get("reasoning") or session.get("reasoning") or "medium"),
                    "skills": copy.deepcopy(body.get("skills") or session.get("selected_skills") or []),
                    "model": str(body.get("model") or ""), "permission_mode": body.get("permission_mode", "ask"),
                    "turn_count": 0, "max_turns": min(MAX_INITIAL_TURNS, max(1, int(body.get("max_turns") or DEFAULT_TURNS))),
                    "created": now, "updated": now, "current_step": "准备开始", "last_output": "", "last_error": ""}
            attachments = body.get("attachments") or []
            if attachments and self.attachments:
                goal["attachments"] = self.attachments.prepare(goal["id"], sid, attachments)
                await self.commit({**self.items, goal["id"]: goal}, attachment_goal=goal["id"])
            else:
                goal["attachments"] = copy.deepcopy(attachments)
                await self.put(goal)
            return copy.deepcopy(goal)

    async def list(self, sid=None):
        await self.initialize()
        if self.unconfirmed_write is not None or self.pending_results:
            async with self.catalog_lock():
                if self.pending_results:
                    await self.commit(self.items)
        return sorted((copy.deepcopy(g) for g in self.items.values() if not sid or g["session_id"] == sid),
                      key=lambda g: g["updated"], reverse=True)

    async def edit(self, gid, body):
        async with self.edit_catalog():
            goal = self.items[gid]
            if goal["status"] in {"active", "complete"} or self.coordinator.has_active(goal["session_id"]):
                raise ValueError("请在目标暂停且会话空闲时编辑")
            title, prompt = body.get("title"), body.get("prompt")
            if not isinstance(title, str) or not isinstance(prompt, str) or not title.strip() or not prompt.strip():
                raise ValueError("名称和目标内容不能为空")
            if body.get("original") != {"title": goal["title"], "prompt": goal["prompt"]}:
                raise ValueError("目标已更改，请重新打开编辑页核对")
            edited = dict(goal, title=title.strip()[:160], prompt=prompt.strip(), updated=time.time())
            await self.put(edited)
            return copy.deepcopy(edited)

    async def control(self, gid, action):
        stopping = None
        async with self.edit_catalog():
            goal = dict(self.items[gid], updated=time.time())
            if action == "continue":
                if goal["status"] == "complete":
                    raise ValueError("已完成的目标不能继续；请创建新目标")
                self.session(goal["session_id"])  # Resolve the owner before acknowledging or scheduling work.
                if self.coordinator.has_active(goal["session_id"]):
                    raise ValueError("此会话正在执行任务，请等当前任务结束")
                if goal["turn_count"] >= goal["max_turns"]:
                    goal["max_turns"] = goal["turn_count"] + DEFAULT_TURNS
                goal.update(status="active", last_error="")
                await self.put(goal)
                if gid not in self.tasks or self.tasks[gid].done():
                    self.tasks[gid] = asyncio.create_task(self.run(gid))
            elif action in {"stop", "blocked", "complete", "delete"}:
                goal["status"] = {"stop": "paused", "blocked": "blocked", "complete": "complete", "delete": "paused"}[action]
                goal["current_step"] = {"complete": "目标已完成。", "blocked": "目标已标记为需要处理。"}.get(action, "已暂停，已完成的操作会保留。")
                if action == "delete":
                    await self.commit({key: row for key, row in self.items.items() if key != gid})
                else:
                    await self.put(goal)
                # Pausing stops supervision; the coordinator owns the current tool until it settles.
                stopping = self.tasks.pop(gid, None)
                if stopping is not None:
                    stopping.cancel()
            else:
                raise ValueError("未知目标操作")
        if stopping is not None:
            await asyncio.gather(stopping, return_exceptions=True)
        return copy.deepcopy(goal)

    async def start_turn(self, gid):
        async with self.catalog_lock():
            goal = self.items.get(gid)
            if self.closing or not goal or goal["status"] != "active":
                return None
            sid = goal["session_id"]
            if goal["turn_count"] >= goal["max_turns"]:
                await self.put(dict(goal, status="budget_limited", current_step=f"已到本次轮次上限，点击继续可增加 {DEFAULT_TURNS} 轮。"))
                return None
            await self.put(dict(goal, current_step=f"正在推进第 {goal['turn_count'] + 1} 轮", updated=time.time()))
            instruction = (f"目标：{goal['prompt']}\n继续完成下一项必要工作并验证。已有成果请复用。"
                "不要把计划当成完成，也不要重复空转。需要用户信息时明确提出。"
                f"只有目标交付并验证完成才在末尾单独写 {DONE}；有具体下一步则写 {CONTINUE}。")
            first = goal["turn_count"] == 0
            session = self.session(sid)
            options = {"task_mode": "goal", "reasoning": goal.get("reasoning", session.get("reasoning", "medium")),
                       "selected_skills": copy.deepcopy(goal.get("skills", session.get("selected_skills", [])))}
            if goal.get("model"):
                options["model"] = goal["model"]
            try:
                return self.coordinator.start_session_turn(sid, lambda: self.stream(
                    sid, instruction, model=goal["model"], permission_mode=goal["permission_mode"],
                    attachments=goal.get("attachments", []) if first else [],
                    suppress_user_message=not first, display_prompt=goal["prompt"]),
                    session=session, options=options, save_options=self.save_sessions,
                    metadata={"mode": "viniper", "goal_id": gid, "model": goal["model"], "permission_mode": goal["permission_mode"]})
            except ActiveRunExists:
                await self.put(dict(goal, status="paused", current_step="会话有其他任务，目标已暂停。"))
                return None

    async def run(self, gid):
        try:
            while (record := await self.start_turn(gid)) is not None:
                output, error, tools = [], "", 0
                handed_off = False
                async for event in self.coordinator.subscribe(record.session_id, record.run_id):
                    if event.get("type") == "queue_dispatch":
                        # A successful goal turn handed the conversation to a queued user request.
                        handed_off = True
                        break
                    if event.get("type") == "text": output.append(event.get("content", ""))
                    if event.get("type") == "error": error = event.get("content", "执行失败")
                    if event.get("type") == "done" and event.get("arithmetic_issue"):
                        error = event["arithmetic_issue"]
                    if event.get("type") == "tool_result": tools += 1
                turn_status = "completed" if handed_off else record.status
                text = "".join(output).strip()
                async with self.catalog_lock():
                    goal = self.items.get(gid)
                    if self.closing or not goal or goal["status"] != "active":
                        return
                    result = dict(goal, turn_count=goal["turn_count"] + 1, updated=time.time(),
                                  last_output=text.replace(DONE, "").replace(CONTINUE, "").strip()[-4000:])
                    if turn_status == "cancelled":
                        result.update(status="paused", current_step="已停止当前任务。")
                    elif error or turn_status == "failed":
                        result.update(status="blocked", last_error=error, current_step="执行失败，需要处理后继续。")
                    elif text.endswith(DONE):
                        result.update(status="complete", current_step="目标已完成。")
                    elif not tools or not text.endswith(CONTINUE):
                        result.update(status="blocked", current_step="本轮没有可继续的执行进展，请补充信息或引导后继续。")
                    saved = await self.save_outcome(result)
                    if not saved or result["status"] != "active":
                        return
                if handed_off and record.task is not None:
                    # Cancelling goal supervision must leave the new owner's tool running.
                    await asyncio.wait({record.task})
                await asyncio.sleep(1)
        except Exception as exc:
            async with self.catalog_lock():
                goal = self.items.get(gid)
                if not self.closing and goal and goal["status"] == "active":
                    await self.save_outcome(dict(goal, status="blocked", last_error=str(exc), current_step="目标暂停，需要处理错误。"))

    async def shutdown(self):
        async with self.lock:
            self.closing = True
            tasks = list(self.tasks.values())
            for task in tasks:
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        async with self.catalog_lock():
            if self.pending_results or self.items and any(goal["status"] == "active" for goal in self.items.values()):
                await self.commit({key: dict(goal, status="paused", current_step="应用退出，目标已暂停。")
                                   if goal["status"] == "active" else goal for key, goal in self.items.items()})
