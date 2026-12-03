import asyncio
import copy
import sys
import tempfile
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'resources/viniper-ui'))
from attachment_store import AttachmentStore
from goal_service import GoalService,DONE,CONTINUE
from agent_run_coordinator import AgentRunCoordinator
from schedule_host import ScheduleHost

class Port:
    def __init__(self): self.saved=None;self.due=[];self.calls=[]
    async def control(self,op,**kwargs):
        self.calls.append((op,kwargs))
        if op=='goals.load':return {'goals':copy.deepcopy(self.saved)}
        if op=='goals.save':self.saved=copy.deepcopy(kwargs['goals']);return {'saved':True}
        if op=='scheduler.claim':return {'due':self.due}
        return {'ok':True}

async def settled(service,gid):
    await asyncio.wait_for(service.tasks[gid],2)

async def check_schedule_shutdown():
    entered, release = asyncio.Event(), asyncio.Event()
    class WaitingPort(Port):
        async def control(self, op, **kwargs):
            if op == "scheduler.claim":
                entered.set()
                await release.wait()
            return await super().control(op, **kwargs)

    port = WaitingPort()
    port.due = [{"id": "during-close", "native_session_id": "s", "prompt": "测试"}]
    coordinator = AgentRunCoordinator()
    calls = []
    async def stream(*args, **kwargs):
        calls.append(args)
        if False:
            yield None
    host = ScheduleHost(port, coordinator, stream, {"s": {"mode": "viniper"}})
    task = asyncio.create_task(host.tick())
    await entered.wait()
    shutdown = asyncio.create_task(host.shutdown())
    await asyncio.sleep(0)
    early = shutdown.done()
    release.set()
    await asyncio.wait_for(asyncio.gather(task, shutdown), 2)
    await coordinator.shutdown()
    assert not early and not calls
    assert any(op == "scheduler.record" and data["accepted"] is False for op, data in port.calls)
    host.start()
    poller = host.task
    try:
        host.start()
        assert host.task is poller
    finally:
        await host.shutdown()
        if not poller.done():
            poller.cancel()
            await asyncio.gather(poller, return_exceptions=True)

async def check_claimed_batch_failures():
    class ReceiptFailurePort(Port):
        fail = True

        async def control(self, op, **kwargs):
            if self.fail and op == "scheduler.record" and kwargs["id"] == "lost-receipt":
                raise RuntimeError("fixture receipt unavailable")
            return await super().control(op, **kwargs)

    port = ReceiptFailurePort()
    names = ["failed-start", "lost-receipt", "delivered"]
    port.due = [{"id": name, "claimId": name + "-once", "native_session_id": name, "prompt": name} for name in names]
    sessions = {name: {"mode": "viniper", "selected_skills": ["draft"], "task_mode": "plan"} for name in names}
    coordinator = AgentRunCoordinator()
    started = []

    async def output(sid):
        started.append(sid)
        yield {"type": "done"}

    def stream(sid, *args, **kwargs):
        if sid == "failed-start":
            raise ValueError("fixture producer failure")
        return output(sid)

    host = ScheduleHost(port, coordinator, stream, sessions)
    error = None
    try:
        await host.tick()
    except Exception as exc:
        error = str(exc)
    await asyncio.sleep(0)
    try:
        assert started == ["lost-receipt", "delivered"], (started, error)
        assert error and "fixture receipt unavailable" in error
        assert not coordinator.has_active("failed-start")
        assert sessions["failed-start"] == {"mode": "viniper", "selected_skills": ["draft"], "task_mode": "plan"}
        outcomes = [(data["claim_id"], data["accepted"]) for op, data in port.calls if op == "scheduler.record"]
        assert outcomes == [("failed-start-once", False), ("delivered-once", True)], outcomes
        port.due = []
        port.fail = False
        await host.tick()
        await host.tick()
        recovered = [data for op, data in port.calls if op == "scheduler.record" and data["id"] == "lost-receipt"]
        assert len(recovered) == 1 and recovered[0]["claim_id"] == "lost-receipt-once" and recovered[0]["accepted"]
        assert started == ["lost-receipt", "delivered"]
        retry = coordinator.start("failed-start", lambda: output("recovered"))
        await retry.task
        assert started[-1] == "recovered"
    finally:
        await host.shutdown()
        await coordinator.shutdown()

async def check_incomplete_dispatch_receipt():
    class Incomplete(Port):
        available = False
        async def control(self, op, **kwargs):
            if not self.available and op == "scheduler.record":
                return {}
            return await super().control(op, **kwargs)

    port = Incomplete()
    port.due = [{"id":"one", "claimId":"occurrence", "native_session_id":"s", "prompt":"核验"}]
    started = []
    async def stream(sid, *args, **kwargs):
        started.append(sid)
        yield {"type":"done"}
    coordinator = AgentRunCoordinator()
    host = ScheduleHost(port, coordinator, stream, {"s":{"mode":"viniper"}})
    try:
        try:
            await host.tick()
        except RuntimeError:
            pass
        await asyncio.sleep(0)
        assert started == ["s"] and "occurrence" in host.unconfirmed, "empty dispatch receipt was finalized"
        port.due = []
        port.available = True
        await host.tick()
        assert started == ["s"] and not host.unconfirmed
        assert any(op == "scheduler.record" and args["claim_id"] == "occurrence" for op, args in port.calls)
    finally:
        await host.shutdown()
        await coordinator.shutdown()


async def check_uncertain_goal_creation():
    class InterruptedPort(Port):
        unavailable = False
        keep_write = False

        async def control(self, op, **kwargs):
            if self.unavailable:
                if op == "goals.save" and self.keep_write:
                    await super().control(op, **kwargs)
                raise OSError("catalogue unavailable")
            return await super().control(op, **kwargs)

    residue = Path(__file__).resolve().parents[2] / "codex/运行残留"
    residue.mkdir(parents=True, exist_ok=True)
    for committed in (False, True):
        with tempfile.TemporaryDirectory(dir=residue) as temp:
            port = InterruptedPort()
            store = AttachmentStore(Path(temp), 100, 100)
            service = GoalService(port=port, coordinator=AgentRunCoordinator(), stream=None,
                                  session=lambda _: {}, save_sessions=lambda: None, attachments=store.goals)
            await service.initialize()
            directory = store.directory("owner")
            directory.mkdir()
            existing = directory / "previous.txt"
            existing.write_bytes(b"old")
            port.unavailable, port.keep_write = True, committed
            try:
                await service.create({"session_id": "owner", "prompt": "文件",
                                      "attachments": [{"name": "new.txt", "data": "YWJj"}]})
            except OSError:
                pass
            else:
                raise AssertionError("creation was reported confirmed while readback was unavailable")
            assert list(directory.iterdir()) == [existing]
            assert len(list(store.goals.pending.glob("*/*"))) == 1
            port.unavailable = False
            await service.create({"session_id": "other", "prompt": "独立目标"})
            rows = await service.list("owner")
            assert len(rows) == int(committed) and len(port.saved) == 1 + int(committed)
            assert len(list(directory.iterdir())) == 1 + int(committed)
            assert existing.read_bytes() == b"old"
            if committed:
                assert Path(rows[0]["attachments"][0]["path"]).read_bytes() == b"abc"
            await service.shutdown()


async def check_missing_catalogue_reply():
    class IncompleteRead(Port):
        missing = True

        async def control(self, op, **kwargs):
            if op == "goals.load" and self.missing:
                return {"ok": True}
            return await super().control(op, **kwargs)

    port = IncompleteRead()
    port.saved = {"kept": {"id": "kept", "session_id": "one", "status": "paused",
                           "current_step": "已暂停", "updated": 1}}
    factory = lambda: GoalService(port=port, coordinator=AgentRunCoordinator(), stream=None,
                                  session=lambda _: {}, save_sessions=lambda: None)
    service = factory()
    try:
        await service.list()
    except RuntimeError:
        pass
    assert "kept" in port.saved and service.items is None, "an incomplete read was mistaken for an empty database"
    port.missing = False
    assert [row["id"] for row in await service.list()] == ["kept"]


async def check_incomplete_save_reply():
    class IncompleteSave(Port):
        def __init__(self):
            super().__init__()
            self.saved = {}
            self.persist = False

        async def control(self, op, **kwargs):
            if op == "goals.save":
                if self.persist:
                    await super().control(op, **kwargs)
                return {}
            return await super().control(op, **kwargs)

    port = IncompleteSave()
    service = GoalService(port=port, coordinator=AgentRunCoordinator(), stream=None,
                          session=lambda _: {}, save_sessions=lambda: None)
    try:
        await service.create({"session_id":"s", "prompt":"复核"})
    except RuntimeError:
        pass
    else:
        raise AssertionError("uncommitted goal advertised after an empty save reply")
    assert not await service.list()
    port.persist = True
    row = await service.create({"session_id":"s", "prompt":"复核"})
    assert [g["id"] for g in await service.list()] == list(port.saved) == [row["id"]]
    await service.shutdown()


async def check_goal_change_receipts():
    class MissingReceipt(Port):
        drop_write_reply = False
        unreadable = False

        async def control(self, op, **kwargs):
            if op == "goals.load" and self.unreadable:
                raise OSError("unavailable readback")
            result = await super().control(op, **kwargs)
            if op == "goals.save" and self.drop_write_reply:
                self.drop_write_reply = False
                raise OSError("lost write receipt")
            return result

    port = MissingReceipt()
    service = GoalService(port=port, coordinator=AgentRunCoordinator(), stream=None,
                          session=lambda _: {}, save_sessions=lambda: None)
    goal = await service.create({"session_id": "first", "prompt": "原目标"})
    gid = goal["id"]
    edit = {"title": "修订标题", "prompt": "修订内容", "original": {"title": "原目标", "prompt": "原目标"}}
    port.drop_write_reply = port.unreadable = True
    try:
        await service.edit(gid, edit)
    except OSError:
        pass
    else:
        raise AssertionError("edit claimed success without its receipt or readback")
    port.unreadable = False
    await service.create({"session_id": "other", "prompt": "独立目标"})
    assert port.saved[gid]["title"] == "修订标题", "later creation reverted a durable goal edit"
    port.drop_write_reply = port.unreadable = True
    try:
        await service.control(gid, "continue")
    except OSError:
        pass
    else:
        raise AssertionError("unconfirmed admission started supervision")
    assert not service.tasks
    port.unreadable = False
    assert (await service.list("first"))[0]["status"] == port.saved[gid]["status"] == "paused"
    port.drop_write_reply = True
    await service.control(gid, "delete")
    assert gid not in port.saved and not await service.list("first")
    await service.shutdown()


async def check_goal_commits():
    class ControlledPort(Port):
        fail = False
        wait = False
        entered = asyncio.Event()
        release = asyncio.Event()

        async def control(self, op, **kwargs):
            if op == "goals.save" and self.wait:
                self.wait = False
                self.entered.set()
                await self.release.wait()
            if op == "goals.save" and self.fail:
                raise RuntimeError("fixture rejected goal write")
            return await super().control(op, **kwargs)

    port = ControlledPort()
    coord = AgentRunCoordinator()
    def factory():
        return GoalService(port=port, coordinator=coord, stream=None, session=lambda sid: {}, save_sessions=lambda: None)
    service = factory()
    first = await service.create({"session_id": "first", "prompt": "原目标"})
    gid = first["id"]
    port.fail = True
    for action in ("continue", "complete", "delete"):
        try:
            await service.control(gid, action)
        except RuntimeError:
            pass
        else:
            raise AssertionError(action)
        assert (await service.list())[0] == first and not service.tasks, action
    port.fail = False
    port.wait = True
    edited = asyncio.create_task(service.edit(gid, {"original": {"title": "原目标", "prompt": "原目标"},
        "title": "编辑后", "prompt": "编辑后"}))
    await port.entered.wait()
    assert (await service.list())[0] == first
    created = asyncio.create_task(service.create({"session_id": "second", "prompt": "独立目标"}))
    await asyncio.sleep(0)
    port.release.set()
    await asyncio.gather(edited, created)
    reopened = factory()
    assert [g["title"] for g in await reopened.list()] == [g["title"] for g in await service.list()]
    assert len(port.saved) == 2
    await service.shutdown()
    await reopened.shutdown()
    await coord.shutdown()

async def check_goal_result_retry():
    class UnavailableReceipt(Port):
        fail = True
        async def control(self, op, **kwargs):
            if op == "goals.save" and self.fail and any(g["turn_count"] for g in kwargs["goals"].values()):
                raise RuntimeError("fixture result not saved")
            return await super().control(op, **kwargs)

    port = UnavailableReceipt()
    coord = AgentRunCoordinator()
    runs = []
    async def stream(sid, *args, **kwargs):
        runs.append(sid)
        yield {"type": "tool_result", "content": "已经执行"}
        yield {"type": "text", "content": "成果已核对 " + DONE}
        yield {"type": "done"}
    service = GoalService(port=port, coordinator=coord, stream=stream, session=lambda sid: {}, save_sessions=lambda: None)
    goal = await service.create({"session_id": "recovery", "prompt": "只执行一次"})
    await service.control(goal["id"], "continue")
    await settled(service, goal["id"])
    port.fail = False
    observed = (await service.list())[0]
    assert (observed["status"], observed["turn_count"], observed["last_output"]) == ("complete", 1, "成果已核对"), observed
    assert observed == port.saved[goal["id"]] and runs == ["recovery"]
    await service.shutdown()
    await coord.shutdown()

async def check_goal_session_admission():
    entered, release, finish = asyncio.Event(), asyncio.Event(), asyncio.Event()
    class SlowAdmission(Port):
        async def control(self, op, **kwargs):
            if op == "goals.save" and any(g["current_step"].startswith("正在推进") for g in kwargs["goals"].values()):
                entered.set()
                await release.wait()
            return await super().control(op, **kwargs)

    port, coord = SlowAdmission(), AgentRunCoordinator()
    session = {"task_mode": "plan", "reasoning": "high", "selected_skills": ["manual"]}
    service = GoalService(port=port, coordinator=coord, stream=None, session=lambda sid: session, save_sessions=lambda: None)
    goal = await service.create({"session_id": "shared", "prompt": "目标", "reasoning": "low", "skills": ["goal"]})
    await service.control(goal["id"], "continue")
    await asyncio.wait_for(entered.wait(), 1)
    async def manual():
        await finish.wait()
        yield {"type": "done"}
    record = coord.start("shared", manual)
    release.set()
    try:
        await settled(service, goal["id"])
        assert session == {"task_mode": "plan", "reasoning": "high", "selected_skills": ["manual"]}, session
        assert port.saved[goal["id"]]["status"] == "paused" and coord.has_active("shared")
    finally:
        finish.set()
        await record.task
        await service.shutdown()
        await coord.shutdown()

async def check_rejected_math_result():
    port, coord = Port(), AgentRunCoordinator()
    async def wrong_endpoint(*args, **kwargs):
        yield {"type":"text", "content":"定稿已完成 " + DONE}
        yield {"type":"done", "status":"failed", "arithmetic_issue":"右端点无法取到"}
    service = GoalService(port=port, coordinator=coord, stream=wrong_endpoint, session=lambda _: {}, save_sessions=lambda: None)
    try:
        goal = await service.create({"session_id":"math-goal", "prompt":"验证半开区间"})
        await service.control(goal["id"], "continue")
        await settled(service, goal["id"])
        result = port.saved[goal["id"]]
        assert (result["status"], result["last_error"], result["turn_count"]) == ("blocked", "右端点无法取到", 1), result
    finally:
        await service.shutdown()
        await coord.shutdown()


async def check_queued_reply_is_not_a_goal_receipt():
    for accepted, expected in ((True, "complete"), (False, "blocked")):
        port, coord = Port(), AgentRunCoordinator()
        ready = asyncio.Event()
        async def stream(*args, **kwargs):
            yield {"type":"tool_result", "content":"目标工具"}
            yield {"type":"text", "content": "目标正文" + (DONE if accepted else "")}
            yield {"type":"done"}
            yield {"type":"queue_dispatch", "item":{"id":"later","text":"另一任务"}}
            await ready.wait()
            yield {"type":"assistant_start"}
            yield {"type":"tool_result", "content":"另一任务的工具"}
            yield {"type":"text","content": "排队任务输出" + ("" if accepted else DONE)}
            if accepted:
                yield {"type":"error","content":"只有排队任务失败"}
            yield {"type":"done"}
        service = GoalService(port=port, coordinator=coord, stream=stream, session=lambda _: {}, save_sessions=lambda: None)
        goal = await service.create({"session_id":"goal-queue","prompt":"独立验收"})
        await service.control(goal["id"], "continue")
        await settled(service, goal["id"])
        row = (await service.list())[0]
        assert (row["status"], row["last_output"], row["turn_count"]) == (expected, "目标正文", 1), row
        assert coord.has_active("goal-queue")
        ready.set()
        await coord._records["goal-queue"].task
        await service.shutdown()
        await coord.shutdown()

async def main():
    port=Port();coordinator=AgentRunCoordinator();requests=[];session={'mode':'viniper'}
    async def stream(sid,prompt,**kwargs):
        requests.append((sid,prompt,kwargs))
        yield {'type':'tool_result','content':'已回读成果'}
        yield {'type':'text','content':'已完成\n'+DONE}
        yield {'type':'done'}
    def factory():return GoalService(port=port,coordinator=coordinator,stream=stream,session=lambda sid:session,save_sessions=lambda:None)
    service=factory();goal=await service.create({'session_id':'s1','prompt':'创建成果并核验','reasoning':'low','skills':['fixture-skill']})
    session.update(task_mode='plan',reasoning='high',selected_skills=['unrelated-skill'])
    await service.control(goal['id'],'continue');await settled(service,goal['id'])
    assert service.items[goal['id']]['status']=='complete'
    assert requests[0][2]['display_prompt']=='创建成果并核验'
    assert session['task_mode']=='goal' and session['reasoning']=='low' and session['selected_skills']==['fixture-skill']
    assert port.saved[goal['id']]['reasoning']=='low' and port.saved[goal['id']]['skills']==['fixture-skill']
    reopened=factory();assert (await reopened.list())[0]['status']=='complete'
    await service.control(goal['id'],'delete');assert not port.saved
    # Automatic continuation belongs to the same user goal. Its original
    # tool restrictions must remain effective even though no new user bubble
    # is displayed for that continuation.
    continuation_requests=[]
    async def continue_goal(sid,prompt,**kwargs):
        continuation_requests.append(kwargs)
        yield {'type':'tool_result','content':'读取下一份资料'}
        yield {'type':'text','content':CONTINUE if len(continuation_requests)==1 else DONE}
        yield {'type':'done'}
    service.stream=continue_goal
    goal=await service.create({'session_id':'s1','prompt':'只用 file.read 完成资料核对'})
    await service.control(goal['id'],'continue');await settled(service,goal['id'])
    assert service.items[goal['id']]['status']=='complete'
    assert [r['display_prompt'] for r in continuation_requests]==[goal['prompt'],goal['prompt']]
    assert [r['suppress_user_message'] for r in continuation_requests]==[False,True]
    await service.control(goal['id'],'delete')
    # No-tool replies cannot auto-loop forever.
    async def no_progress(*args,**kwargs):
        yield {'type':'text','content':'还需要继续\n'+CONTINUE}
        yield {'type':'done'}
    service.stream=no_progress
    goal=await service.create({'session_id':'s1','prompt':'推进任务'})
    await service.control(goal['id'],'continue');await settled(service,goal['id'])
    assert service.items[goal['id']]['status']=='blocked'
    assert service.items[goal['id']]['turn_count']==1
    await service.control(goal['id'],'delete')
    # Pause changes the controller without killing a tool already running.
    gate=asyncio.Event();started=asyncio.Event()
    async def slow(*args,**kwargs):
        started.set();await gate.wait()
        yield {'type':'tool_result','content':'工具已安全结束'}
        yield {'type':'text','content':'完成\n'+DONE};yield {'type':'done'}
    service.stream=slow;goal=await service.create({'session_id':'s1','prompt':'慢任务'})
    await service.control(goal['id'],'continue');await started.wait()
    await service.control(goal['id'],'stop');assert coordinator.has_active('s1')
    gate.set()
    for _ in range(100):
        if not coordinator.has_active('s1'):break
        await asyncio.sleep(.001)
    assert service.items[goal['id']]['status']=='paused'
    # Scheduled work waits while the exact conversation is active, then uses
    # the same model/permissions/run coordinator, without another agent.
    gate.clear();started.clear();record=coordinator.start('s1',lambda:slow())
    await started.wait();port.due=[{'id':'cron1','native_session_id':'s1','prompt':'定时任务'}]
    sessions={'s1':{'mode':'viniper','model':'qwen-local','permission_mode':'ask','selected_skills':['previous-turn']}}
    host=ScheduleHost(port,coordinator,stream,sessions);await host.tick()
    assert port.calls[-1][0]=='scheduler.defer' and sessions['s1']['selected_skills']==['previous-turn']
    gate.set();await record.task
    await host.tick();assert coordinator.has_active('s1')
    await coordinator._records['s1'].task
    assert sessions['s1']['selected_skills']==[]
    assert requests[-1][2]['model']=='qwen-local' and requests[-1][2]['permission_mode']=='ask'
    assert any(op=='scheduler.record' and data['accepted'] for op,data in port.calls)
    await service.shutdown();await coordinator.shutdown()
    await check_queued_reply_is_not_a_goal_receipt()
    await check_rejected_math_result()
    await check_missing_catalogue_reply()
    await check_incomplete_save_reply()
    await check_goal_change_receipts()
    await check_uncertain_goal_creation()
    await check_goal_commits()
    await check_goal_result_retry()
    await check_goal_session_admission()
    await check_schedule_shutdown()
    await check_claimed_batch_failures()
    await check_incomplete_dispatch_receipt()
    print('V2_GOALS_SCHEDULER_PASS')
asyncio.run(main())
