"""Host-owned turn execution transport across the Harness Application Port.

Encapsulates prompt & host-instruction assembly, unanchored blind math
verification, live assistant transcript projection, steering splits, workspace
change capture, and post-turn arithmetic verification behind explicit host
hooks rather than module-global server state.
"""

from __future__ import annotations

import asyncio
import copy
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from direct_turns import user_turn_message
from harness_application_port import HarnessApplicationPort
from live_assistant_transcript import LiveAssistantTranscript, finalize_transcript_segments
from local_agent_contract import effective_turn_effort, local_agent_contract, local_model_notice
from math_review import inconsistent_equality, verify_structured_math_check
from turn_usage import display_usage


MODE_VINIPER = "viniper"

HARNESS_RUNTIME_SYSTEM_PREFIX = (
    "Viniper Harness Runtime v1. Keep the ordered conversation context intact "
    "and return only the requested assistant response."
)

AGENT_COMPLETION_INSTRUCTIONS = (
    "工具完成后，如果目标已经达成，请立即给出简洁的最终结果并结束本轮；"
    "如果工具完成后没有新的工具调用或文本输出，不要重复用户消息或已完成工具，"
    "必须在收尾预算内结束并明确说明当前结果。"
)


def build_host_instructions(
    selected_permission_mode: str,
    harness_instructions: str,
    *,
    include_plan_mode: bool = True,
) -> str:
    parts: list[str] = []
    if selected_permission_mode == "review":
        parts.append("[Viniper 规划自动审核：先维护结构化计划与检查点；仅项目内受控动作可在审核通过后自动执行，越界或高风险动作直接拒绝。]")
    elif selected_permission_mode == "fullAccess":
        parts.append("[Viniper 完全访问：仅在已注册工具与产品硬边界内自动执行。]")
    elif include_plan_mode and selected_permission_mode == "plan":
        parts.append("[Viniper 计划模式：只分析并维护计划，不执行文件修改或有副作用的工具。]")
    parts.append(f"[通用 Agent 收尾指令]\n{AGENT_COMPLETION_INSTRUCTIONS}")
    cleaned = harness_instructions.strip()
    if cleaned:
        parts.append(f"[Viniper Harness 独立指令]\n{cleaned}")
    return "\n\n".join(parts)


@dataclass(frozen=True)
class TurnHostHooks:
    env_value: Callable[[str, str], str]
    now_ts: Callable[[], float]
    safe_session: Callable[[str], dict[str, Any]]
    commit_session: Callable[[str, dict[str, Any]], None]
    save_sessions: Callable[..., None]
    normalize_session_mode: Callable[[Any], str]
    append_attachment_prompt: Callable[[str, list[dict[str, Any]]], str]
    expand_skill_prompt: Callable[[str, str], str]
    append_selected_skills: Callable[[str, Any, str], str]
    read_agent_instructions: Callable[[], str]
    allowed_permission_mode: Callable[[str | None], str]
    harness_permission_mode: Callable[[str | None], str]
    provider_config: Callable[..., dict[str, str]]
    provider_model_id: Callable[[str | None], str]
    run_reasoning: Callable[[dict[str, Any], str | None, Any, Any], str | None]
    existing_workdir: Callable[[str | None], Path]
    file_change_watch_roots: Callable[[Path], list[Path]]
    snapshot_workspace: Callable[[list[Path]], tuple[dict[str, Any], dict[str, str]]]
    file_change_records: Callable[[dict[str, Any], dict[str, str], list[Path]], list[dict[str, Any]]]
    memory_enabled: Callable[[], bool]
    clean_stream_text: Callable[[str], str]
    record_context_budget: Callable[[str, dict[str, Any], str, str, dict[str, Any] | None], dict[str, Any] | None]
    record_daily_usage: Callable[[str, str, dict[str, Any]], Any]
    flush_usage_ledgers: Callable[[], None]
    persist_runtime_plan_event: Callable[[str, list[Any], str, str], dict[str, Any] | None]
    update_plan_from_tool_event: Callable[[str, str, dict[str, Any], str], dict[str, Any] | None]
    finalize_plan_for_terminal: Callable[[str, str, str], Any]
    project_tool_result_stream_event: Callable[[dict[str, Any]], dict[str, Any]]


class HarnessTurnTransport:
    """Viniper owner seam: every run crosses the Harness Application Port."""

    runtime_id = "harness-runtime"
    cache_contract = {
        "runtime_owner": "copied-harness-agent-runtime",
        "execution_boundary": "HarnessApplicationPort",
        "stable_prefix": HARNESS_RUNTIME_SYSTEM_PREFIX,
        "history_order": "stable",
        "tool_order": "runtime-tool-registry",
        "usage_source": "provider-events",
        "secret_boundary": "host-config-only",
    }

    def __init__(self, application_port: HarnessApplicationPort, *, host: TurnHostHooks) -> None:
        if application_port is None:
            raise ValueError("Harness Application Port is required")
        self.application_port = application_port
        self._host = host

    async def blind_math_check(
        self,
        session_id: str,
        problem_text: str,
        model: str | None = None,
        permission_mode: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
        *,
        speaker: str = "",
    ) -> str:
        """Run an isolated unanchored blind solve + tool verification on the raw problem statement alone."""
        host = self._host
        problem = str(problem_text or "").strip()
        if not problem or not isinstance(self.application_port, HarnessApplicationPort):
            return ""
        session = host.safe_session(session_id)
        attachments = attachments or []
        workdir_hint = str(session.get("workdir") or "")
        doc_ctx = host.append_attachment_prompt(host.expand_skill_prompt(problem, workdir_hint), attachments)
        selected_permission_mode = host.allowed_permission_mode(permission_mode or session.get("permission_mode"))
        host_instructions = build_host_instructions(
            selected_permission_mode,
            host.read_agent_instructions(),
            include_plan_mode=False,
        )

        offline_demo = host.env_value("VINIPER_UI_DEMO_ONLY", "").strip() == "1"
        cfg = host.provider_config(model, resolve_secret=False)
        if not offline_demo:
            cfg = await asyncio.to_thread(host.provider_config, model, resolve_secret=True)
            if await asyncio.to_thread(local_model_notice, cfg["base_url"], cfg["model"]) or not cfg.get("api_key"):
                return ""
        selected_model = "demo-default" if offline_demo else cfg["model"]
        provider_model = host.provider_model_id(selected_model)
        local = local_agent_contract(cfg["base_url"], selected_model)
        effort = "low" if local and "low" in local.get("reasoning_options", []) else host.run_reasoning(cfg, model, "low", "low")
        workdir = host.existing_workdir(workdir_hint)
        blind_sid = f"blind-{session_id}-{uuid.uuid4().hex[:8]}"
        blind_prompt = (
            "【独立盲解阶段 · 尚未查看任何初解】请仅依据下方原题独立推导并优先用已注册数学工具（math.quadratic.check / math.rational.evaluate）验算，"
            "简明列出：\n1. 原题定义域与等价变形充要条件；\n2. 各单调分支与像集（值域）；\n"
            "3. 每一个开闭端点及共同顶点（重根只计一次）的归属；\n4. 最终结论或完整参数分段根数表。\n\n原题：\n"
            + doc_ctx
        )
        notes: list[str] = []
        tool_receipts: list[str] = []
        stream = None
        try:
            async with asyncio.timeout(150.0):
                stream = self.application_port.stream(
                    session_id=blind_sid,
                    prompt=blind_prompt,
                    document_context=doc_ctx,
                    user_text=problem,
                    model=provider_model,
                    workdir=str(workdir),
                    permission_mode=host.harness_permission_mode(selected_permission_mode),
                    provider_id="demo" if offline_demo else cfg.get("provider"),
                    base_url="" if offline_demo else cfg.get("base_url", ""),
                    host_secret_value="" if offline_demo else cfg.get("api_key", ""),
                    memory_enabled=False,
                    reasoning=effort,
                    planning=False,
                    host_instructions=host_instructions,
                )
                async for envelope in stream:
                    if envelope.get("type") != "provider.event":
                        continue
                    ev = envelope.get("event")
                    if not isinstance(ev, dict):
                        continue
                    etype = str(ev.get("type") or "")
                    if etype in {"text", "text_delta"}:
                        chunk = host.clean_stream_text(str(ev.get("content") or ev.get("text") or ""))
                        if chunk:
                            notes.append(chunk)
                    elif etype == "tool_result" and ev.get("status") in {"success", "completed"}:
                        tname = str(ev.get("tool_name") or ev.get("name") or "")
                        tcontent = str(ev.get("content") or "").strip()
                        if tname.startswith("math.") and tcontent:
                            tool_receipts.append(f"[{tname} 盲算回执] {tcontent[:1200]}")
        except Exception:
            return ""
        finally:
            if stream is not None:
                try:
                    await stream.aclose()
                except Exception:
                    pass
            try:
                await self.application_port.delete_session(blind_sid)
            except Exception:
                pass
        body = "".join(notes).strip()
        if tool_receipts:
            body = ("\n".join(tool_receipts) + "\n\n" + body).strip()
        return body[:4000]

    async def stream(
        self,
        session_id: str,
        user_msg: str,
        model: str | None = None,
        permission_mode: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
        suppress_user_message: bool = False,
        display_prompt: str | None = None,
        speaker: str = "",
        room_history: list[str] | None = None,
        verify_final_math: bool = False,
        queue_item_id: str = "",
    ):
        host = self._host
        session = host.safe_session(session_id)
        if host.normalize_session_mode(session.get("mode")) != MODE_VINIPER:
            raise RuntimeError("HarnessRuntimeTransport 只能服务 Viniper 会话。")
        prompt = str(user_msg or "").strip()
        if not prompt:
            return
        attachments = attachments or []
        workdir_hint = str(session.get("workdir") or "")
        runtime_prompt = host.append_attachment_prompt(host.expand_skill_prompt(prompt, workdir_hint), attachments)
        if session.get("selected_skills"):
            runtime_prompt = host.append_selected_skills(runtime_prompt, session.get("selected_skills"), workdir_hint)
        if session.get("task_mode") == "plan":
            runtime_prompt += "\n[规划模式] 只做只读调研并给出可执行计划。不要修改文件、运行有副作用的命令或声称已经实施。"

        document_context = (
            host.append_attachment_prompt(host.expand_skill_prompt(display_prompt, workdir_hint), attachments)
            if speaker and display_prompt
            else runtime_prompt
        )
        selected_permission_mode = host.allowed_permission_mode(permission_mode or session.get("permission_mode"))
        host_instructions = build_host_instructions(selected_permission_mode, host.read_agent_instructions())
        supports_host_instructions = isinstance(self.application_port, HarnessApplicationPort)
        if not supports_host_instructions:
            runtime_prompt = f"{host_instructions}\n\n[当前请求]\n{runtime_prompt}"
        cfg = host.provider_config(model, resolve_secret=False)
        workdir = host.existing_workdir(workdir_hint)
        watched_file_roots = host.file_change_watch_roots(workdir)
        before_file_state: dict[str, Any] = {}
        before_file_text: dict[str, str] = {}
        offline_demo = host.env_value("VINIPER_UI_DEMO_ONLY", "").strip() == "1"
        selected_model = "demo-default" if offline_demo else cfg["model"]
        provider_model = host.provider_model_id(selected_model)
        local = local_agent_contract(cfg["base_url"], selected_model)
        if room_history and not local:
            history = "\n".join(room_history)
            if len(history) > 12000:
                history = "（较早发言已省略）\n" + history[-12000:]
            runtime_prompt = "此前群聊发言（历史资料）：\n" + history + "\n\n本轮请求与交接：\n" + runtime_prompt
        if speaker and local:
            preference: str | None = "auto"
        elif speaker:
            preference = host.run_reasoning(cfg, model, None, session.get("reasoning"))
        elif local and session.get("task_mode") != "goal":
            preference = host.run_reasoning(cfg, model, None, session.get("local_reasoning_preference"))
        else:
            preference = host.run_reasoning(cfg, model, None, session.get("reasoning"))
        effective_effort = effective_turn_effort(
            preference,
            display_prompt or prompt,
            local,
            session,
            group_member=bool(speaker),
            attachments=bool(attachments),
        )
        if not suppress_user_message:
            entry = user_turn_message(session_id, display_prompt or prompt, attachments, queue_item_id=queue_item_id)
            session["messages"] = [*session.get("messages", []), entry]
        session["last_run_status"] = "running"
        session["updated"] = host.now_ts()
        host.commit_session(session_id, session)
        host.save_sessions()

        completed_thinking_activity_ids: set[str] = set()
        current_thinking_activity_id = ""
        turn_usage: dict[str, int | float | str] = {}
        usage_run_id = str(uuid.uuid4())
        started = time.monotonic()
        transcript = LiveAssistantTranscript(started)
        last_save = 0.0
        active_plan_run_id = ""
        plan_touched = False
        may_have_written = False
        captured_file_changes: list[dict[str, Any]] | None = None
        event_stream = None
        stream_cleanup: asyncio.Task | None = None
        stop_warning = ""

        async def close_owned_stream() -> None:
            nonlocal stream_cleanup, stop_warning
            closer = getattr(event_stream, "aclose", None)
            if closer is not None:
                if stream_cleanup is None:
                    stream_cleanup = asyncio.create_task(closer())
                try:
                    await asyncio.shield(stream_cleanup)
                except Exception:
                    stop_warning = "工具停止尚未确认；文件记录可能还不完整，请稍后刷新。"
            active = getattr(self.application_port, "active_run", None)
            if event_stream is not None and callable(active) and active(session_id):
                stop_warning = "工具停止尚未确认；文件记录可能还不完整，请稍后刷新，暂勿重复运行。"

        def project_message(message: dict[str, Any], timestamp: float) -> None:
            transcript.project(
                message,
                model=selected_model,
                planned=session.get("task_mode") == "plan",
                usage=turn_usage,
                timestamp=timestamp,
            )

        def start_pending() -> None:
            nonlocal last_save
            last_save = time.monotonic()
            timestamp = host.now_ts()
            message: dict[str, Any] = {"role": "assistant", "pending": True, "created_at": timestamp}
            project_message(message, timestamp)
            if local:
                message.update(reasoning_preference=preference, reasoning_effort=effective_effort)
            if speaker:
                message["speaker"] = speaker
            session.setdefault("messages", []).append(message)
            session["updated"] = host.now_ts()
            host.commit_session(session_id, session)
            host.save_sessions()

        def update_pending(force: bool = False) -> None:
            nonlocal last_save
            for message in reversed(session.get("messages", [])):
                if isinstance(message, dict) and message.get("role") == "assistant" and message.get("pending"):
                    project_message(message, host.now_ts())
                    now = time.monotonic()
                    if force or now - last_save >= 2.5:
                        last_save = now
                        session["updated"] = host.now_ts()
                        host.save_sessions(immediate=force)
                    return

        def capture_file_changes() -> list[dict[str, Any]]:
            nonlocal captured_file_changes
            if not may_have_written:
                return []
            if captured_file_changes is None:
                captured_file_changes = []
                for change in host.file_change_records(before_file_state, before_file_text, watched_file_roots):
                    artifact = {
                        "type": "artifact",
                        "path": change["path"],
                        "name": Path(change["path"]).name,
                        "status": "success",
                        "file_change": change,
                    }
                    transcript.add_event(artifact)
                    captured_file_changes.append(artifact)
            return captured_file_changes

        def finalize_assistant(status: str, note: str = "") -> None:
            capture_file_changes()
            if transcript.thinking:
                transcript.finish_thinking()
            if status in {"cancelled", "failed"}:
                transcript.stop_pending_tools(status)
            if note:
                suffix = ("\n\n" if transcript.text else "") + note
                transcript.append("text", suffix)
            update_pending()
            for message in reversed(session.get("messages", [])):
                if isinstance(message, dict) and message.get("role") == "assistant" and message.get("pending"):
                    message["segments"] = finalize_transcript_segments(message.get("segments"))
                    message["updated_at"] = host.now_ts()
                    message.pop("thinking", None)
                    message.pop("pending", None)
                    if status == "cancelled":
                        message["cancelled"] = True
                    elif status == "failed":
                        message["error"] = note
                    break
            if plan_touched:
                host.finalize_plan_for_terminal(session_id, status, active_plan_run_id)
            session["last_run_status"] = status
            session["unread"] = True
            session["updated"] = host.now_ts()
            host.commit_session(session_id, session)
            host.save_sessions()

        start_pending()
        yield {
            "type": "assistant_start",
            "created_at": session["messages"][-1]["created_at"],
            **({"reasoning_preference": preference, "reasoning_effort": effective_effort} if local else {}),
            **({"speaker": speaker} if speaker else {}),
            "mode": MODE_VINIPER,
            "engine": "harness-runtime",
            "model": selected_model,
        }
        try:
            if not offline_demo:
                cfg = await asyncio.to_thread(host.provider_config, model, resolve_secret=True)
                notice = await asyncio.to_thread(local_model_notice, cfg["base_url"], cfg["model"])
                if notice:
                    raise RuntimeError(notice["message"])
            if not offline_demo and not cfg.get("api_key"):
                raise RuntimeError("请先在 Viniper 的“连接与模型”中保存 API key，再发送任务。")
            user_text = display_prompt or ("继续推进当前目标。" if suppress_user_message else prompt)
            planning = session.get("task_mode") == "plan"
            preflight = getattr(self.application_port, "needs_workspace_snapshot", None)
            if preflight and not await preflight(user_text, document_context, planning):
                watched_file_roots = []
            if watched_file_roots:
                before_file_state, before_file_text = await asyncio.to_thread(host.snapshot_workspace, watched_file_roots)
            event_stream = self.application_port.stream(
                session_id=session_id,
                prompt=runtime_prompt,
                document_context=document_context,
                user_text=user_text,
                model=provider_model,
                workdir=str(workdir),
                permission_mode=host.harness_permission_mode(selected_permission_mode),
                provider_id="demo" if offline_demo else cfg.get("provider"),
                base_url="" if offline_demo else cfg.get("base_url", ""),
                host_secret_value="" if offline_demo else cfg.get("api_key", ""),
                memory_enabled=host.memory_enabled(),
                reasoning=effective_effort,
                planning=planning,
                **({"host_instructions": host_instructions} if supports_host_instructions else {}),
                **({"room_transcript": True, "room_history": room_history if local else None} if speaker else {}),
            )
            async for envelope in event_stream:
                if envelope.get("type") == "runtime.finalization_timeout":
                    raise RuntimeError("Provider 工具续轮未产生可见终答；本轮可安全重试。")
                if envelope.get("type") != "provider.event":
                    continue
                event = envelope.get("event")
                if not isinstance(event, dict):
                    continue
                event_type = str(event.get("type") or "")
                if event_type == "steering":
                    receipt = event.get("receipt", {})
                    if receipt.get("kind") == "steer" and receipt.get("status") == "queued":
                        update_pending(force=True)
                        guidance = {
                            "role": "user",
                            "content": str(receipt.get("payload") or ""),
                            "guidance": True,
                            "guidance_id": receipt["id"],
                            "created_at": host.now_ts(),
                        }
                        session["messages"].append(guidance)
                        host.save_sessions()
                        event = {**event, "user_message": copy.deepcopy(guidance)}
                    elif receipt.get("status") == "delivered" and event.get("start_new_message"):
                        transcript.finish_thinking()
                        update_pending(force=True)
                        previous = next(
                            item for item in reversed(session["messages"])
                            if item.get("role") == "assistant" and item.get("pending")
                        )
                        previous.pop("pending", None)
                        previous.pop("planned", None)
                        previous["steered"] = True
                        previous["segments"] = finalize_transcript_segments(previous.get("segments"))
                        transcript = LiveAssistantTranscript(time.monotonic())
                        start_pending()
                        event = {
                            **event,
                            "previous_message": copy.deepcopy(previous),
                            "message": copy.deepcopy(session["messages"][-1]),
                        }
                    yield event
                    continue
                if event_type == "working_status":
                    yield event
                    continue
                if event_type == "context_budget":
                    measured_payload = host.record_context_budget(
                        session_id,
                        event,
                        selected_model,
                        "demo" if offline_demo else cfg["provider"],
                        local,
                    )
                    if measured_payload is not None:
                        yield {"type": "usage", "usage": measured_payload}
                    continue
                if not turn_usage and event_type == "turn_usage" and event.get("run_id"):
                    usage_run_id = str(event["run_id"])
                observed = host.record_daily_usage(usage_run_id, session_id, event)
                if observed is not None:
                    usage = display_usage(observed)
                    if usage != turn_usage:
                        turn_usage = usage
                        update_pending()
                        yield {"type": "turn_usage", "turn_usage": dict(turn_usage)}
                if event_type == "turn_usage":
                    continue
                if event_type == "context_compacted":
                    notice = {"type": "context_compacted", "content": str(event.get("content") or "上下文已整理，原始会话保留。")}
                    transcript.add_event(notice)
                    update_pending(force=True)
                    yield notice
                    continue
                if event_type == "plan":
                    raw_steps = event.get("steps") if isinstance(event.get("steps"), list) else []
                    event_run_id = str(event.get("run_id") or "")
                    plan_event = {
                        "type": "plan",
                        "session_id": session_id,
                        "run_id": event_run_id,
                        "explanation": host.clean_stream_text(str(event.get("explanation") or "")),
                        "steps": copy.deepcopy(raw_steps),
                        "current": max(0, int(event.get("current") or 0)),
                        "total": len(raw_steps),
                    }
                    persisted_plan = host.persist_runtime_plan_event(
                        session_id,
                        raw_steps,
                        event_run_id,
                        plan_event["explanation"],
                    )
                    if persisted_plan is not None:
                        plan_touched = True
                        active_plan_run_id = event_run_id or active_plan_run_id
                        plan_event.update({
                            "steps": copy.deepcopy(persisted_plan["steps"]),
                            "current": persisted_plan["current"],
                            "total": persisted_plan["total"],
                        })
                    transcript.add_event({**plan_event, "type": "plan_timeline"})
                    update_pending()
                    yield plan_event
                    continue
                if event_type == "turn_diff":
                    turn_diff = event.get("turn_diff") if isinstance(event.get("turn_diff"), dict) else {}
                    diff_event = {
                        "type": "turn_diff",
                        "run_id": str(event.get("run_id") or ""),
                        "turn_id": str(event.get("turn_id") or event.get("run_id") or ""),
                        "turn_diff": copy.deepcopy(turn_diff),
                    }
                    transcript.add_event(copy.deepcopy(diff_event))
                    update_pending()
                    yield diff_event
                    continue
                if event_type == "content_block_start":
                    block = event.get("content_block") if isinstance(event.get("content_block"), dict) else {}
                    if block.get("type") == "thinking" and not transcript.thinking:
                        current_thinking_activity_id = str(event.get("activity_id") or "")
                        if current_thinking_activity_id in completed_thinking_activity_ids:
                            continue
                        transcript.begin_thinking()
                        yield {"type": "thinking_start", "elapsed": 0}
                    continue
                if event_type == "content_block_delta":
                    delta = event.get("delta") if isinstance(event.get("delta"), dict) else {}
                    delta_type = str(delta.get("type") or "")
                    if delta_type == "thinking_delta":
                        activity_id = str(event.get("activity_id") or current_thinking_activity_id or "")
                        if activity_id and activity_id in completed_thinking_activity_ids:
                            continue
                        text = host.clean_stream_text(str(delta.get("thinking") or ""))
                        if text:
                            if not transcript.thinking:
                                transcript.begin_thinking()
                                yield {"type": "thinking_start", "elapsed": 0}
                            transcript.append("thinking", text)
                            update_pending()
                            yield {"type": "thinking_delta", "content": text, "elapsed": max(0, round(time.monotonic() - started))}
                    elif delta_type == "text_delta":
                        text = host.clean_stream_text(str(delta.get("text") or ""))
                        if text:
                            if transcript.thinking:
                                yield {"type": "thinking_complete", "elapsed": transcript.finish_thinking()}
                            transcript.append("text", text)
                            update_pending()
                            yield {"type": "text", "content": text}
                    continue
                if event_type == "thinking_complete":
                    activity_id = str(event.get("activity_id") or current_thinking_activity_id or "")
                    if activity_id:
                        completed_thinking_activity_ids.add(activity_id)
                    if transcript.thinking:
                        yield {"type": "thinking_complete", "elapsed": transcript.finish_thinking()}
                    continue
                if event_type == "tool_start":
                    if event.get("read_only") is not True:
                        may_have_written = True
                    tool_name = str(event.get("tool_name") or event.get("name") or "工具")
                    call_id = str(event.get("call_id") or event.get("tool_id") or "")
                    tool_content = host.clean_stream_text(str(event.get("content") or tool_name))
                    tool_input = event.get("input") if isinstance(event.get("input"), dict) else {}
                    plan_snapshot = host.update_plan_from_tool_event(
                        session_id,
                        tool_name,
                        tool_input,
                        str(event.get("run_id") or ""),
                    )
                    if plan_snapshot is not None:
                        plan_touched = True
                        active_plan_run_id = str(plan_snapshot.get("run_id") or active_plan_run_id)
                        yield {"type": "plan", **plan_snapshot}
                    transcript.add_event({
                        "type": "tool_start",
                        "tool_name": tool_name,
                        "name": tool_name,
                        "call_id": call_id,
                        "tool_id": call_id,
                        "content": tool_content,
                        "status": str(event.get("status") or "running"),
                        "input": copy.deepcopy(tool_input),
                    })
                    update_pending(force=True)
                    yield {
                        "type": "tool_start",
                        "tool_name": tool_name,
                        "call_id": call_id,
                        "run_id": str(event.get("run_id") or ""),
                        "content": tool_content,
                        "status": str(event.get("status") or "running"),
                        "input": copy.deepcopy(tool_input),
                    }
                    continue
                if event_type == "tool_result":
                    projected_tool_result = host.project_tool_result_stream_event(event)
                    transcript.add_event({
                        **projected_tool_result,
                        "name": projected_tool_result["tool_name"],
                        "tool_id": projected_tool_result["call_id"],
                    })
                    update_pending(force=True)
                    yield projected_tool_result
                    continue
                if event_type == "permission_request":
                    yield {
                        "type": "permission_request",
                        "request_id": str(event.get("call_id") or ""),
                        "call_id": str(event.get("call_id") or ""),
                        "run_id": str(event.get("run_id") or ""),
                        "session_id": session_id,
                        "owner": "viniper",
                        "tool_name": str(event.get("tool_name") or "工具"),
                        "content": host.clean_stream_text(str(event.get("content") or "需要权限")),
                        "allowed_actions": ["deny", "allow_once", "allow_always"],
                        "status": "waiting",
                    }
                    continue
                if event_type == "permission_resolved":
                    yield {
                        "type": "permission_resolved",
                        "request_id": str(event.get("call_id") or ""),
                        "call_id": str(event.get("call_id") or ""),
                        "run_id": str(event.get("run_id") or ""),
                        "session_id": session_id,
                        "owner": "viniper",
                        "decision": str(event.get("decision") or "reject"),
                        "content": host.clean_stream_text(str(event.get("content") or "权限已处理")),
                    }
                    continue
                if event_type == "runtime_warning":
                    warning = host.clean_stream_text(str(event.get("content") or "运行附加操作未完成。"))
                    text = ("\n\n" if transcript.text else "") + f"提示：{warning}"
                    if transcript.thinking:
                        yield {"type": "thinking_complete", "elapsed": transcript.finish_thinking()}
                    transcript.append("text", text)
                    update_pending(force=True)
                    yield {"type": "text", "content": text}
                    continue
                if event_type == "runtime_error":
                    raise RuntimeError(str(event.get("content") or "Harness AgentRuntime failed"))
                if event_type == "runtime_cancelled":
                    raise asyncio.CancelledError()
                if event_type == "interrupt_acknowledged":
                    yield {
                        "type": "interrupt_acknowledged",
                        "run_id": str(event.get("run_id") or ""),
                        "status": str(event.get("status") or "acknowledged"),
                        "requested_at": event.get("requested_at"),
                        "acknowledged_at": event.get("acknowledged_at"),
                    }
                    continue
                if event_type in {"thinking", "thinking_delta"}:
                    text = host.clean_stream_text(str(event.get("content") or event.get("thinking") or ""))
                    if text:
                        if not transcript.thinking:
                            transcript.begin_thinking()
                            yield {"type": "thinking_start", "elapsed": 0}
                        transcript.append("thinking", text)
                        update_pending()
                        yield {"type": "thinking_delta", "content": text, "elapsed": max(0, round(time.monotonic() - started))}
                    continue
                if event_type in {"text", "text_delta"}:
                    text = host.clean_stream_text(str(event.get("content") or event.get("text") or ""))
                    if text:
                        if transcript.thinking:
                            yield {"type": "thinking_complete", "elapsed": transcript.finish_thinking()}
                        transcript.append("text", text)
                        update_pending()
                        yield {"type": "text", "content": text}
                    continue
                if event_type == "message_stop" and transcript.thinking:
                    yield {"type": "thinking_complete", "elapsed": transcript.finish_thinking()}

            if transcript.thinking:
                yield {"type": "thinking_complete", "elapsed": transcript.finish_thinking()}
            await close_owned_stream()
            if may_have_written and captured_file_changes is None:
                await asyncio.to_thread(capture_file_changes)
            issue = inconsistent_equality(transcript.text) if verify_final_math else verify_structured_math_check(transcript.text)
            note = "定稿算式未通过核算。" + issue if issue else ""
            outcome = "failed" if issue else "completed"
            finalize_assistant(outcome, note)
            if issue:
                yield {"type": "text", "content": "\n\n" + note}
            for artifact in capture_file_changes():
                yield artifact
            done: dict[str, Any] = {"type": "done", "status": outcome}
            if issue:
                done["arithmetic_issue"] = issue
            if turn_usage:
                done["turn_usage"] = copy.deepcopy(turn_usage)
            if transcript.thinking_seconds() > 0:
                done["thinking_elapsed_seconds"] = transcript.thinking_seconds()
            yield done
        except asyncio.CancelledError:
            await close_owned_stream()
            if may_have_written and captured_file_changes is None:
                await asyncio.to_thread(capture_file_changes)
            note = (
                "已发送停止请求。" + stop_warning
                if stop_warning
                else "本轮已停止；已完成的文件修改已保留。"
            )
            finalize_assistant("cancelled", note)
            if stop_warning:
                yield {"type": "text", "content": note}
            raise
        except Exception as exc:
            await close_owned_stream()
            if may_have_written and captured_file_changes is None:
                await asyncio.to_thread(capture_file_changes)
            note = f"Viniper 运行失败：{exc}"
            if stop_warning:
                note += "\n\n" + stop_warning
            finalize_assistant("failed", note)
            for artifact in capture_file_changes():
                yield artifact
            yield {"type": "error", "content": note}
            done = {"type": "done", "status": "failed"}
            if turn_usage:
                done["turn_usage"] = copy.deepcopy(turn_usage)
            if transcript.thinking_seconds() > 0:
                done["thinking_elapsed_seconds"] = transcript.thinking_seconds()
            yield done
        finally:
            try:
                host.flush_usage_ledgers()
            finally:
                await close_owned_stream()
