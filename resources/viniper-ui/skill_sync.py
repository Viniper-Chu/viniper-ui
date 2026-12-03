"""Canonical Python skill catalog, localization, prompt expansion, and file store.

Owns local and workspace SKILL.md discovery, frontmatter parsing, localized
display metadata, slash-directive expansion, personal skill creation, and
conflict-checked atomic skill updates for the Python host.
"""

from __future__ import annotations

import copy
import json
import os
import re
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping


EDITABLE_SOURCES = frozenset({
    "viniper-user",
    "workspace-agents",
    "workspace-codex",
    "global-codex",
    "global-agents",
})

SOURCE_DISPLAY_NAMES = {
    "viniper-user": "我的技能",
    "built-in": "内置技能",
    "workspace-agents": "项目技能",
    "workspace-codex": "项目技能",
    "project-claude": "项目 Claude 技能",
    "project-app-claude": "Viniper 内置 Claude 技能",
    "project-app-agents": "Viniper 内置技能",
    "project-agents": "项目通用技能",
    "global-claude": "Claude 用户技能",
    "global-codex": "Codex 用户技能",
    "global-agents": "通用用户技能",
    "local": "本地技能",
}

ZH_CN_SKILL_METADATA: dict[str, dict[str, str]] = {
    "math-solution-review": {"name": "数学解答复核"},
    "local-math-documents": {"name": "高中数学文档", "description": "制作数学讲义、师生版本和 Word/PDF，保留完整原题原解并核对实际页面。"},
    "karpathy-llm-wiki": {"name": "个人知识库", "description": "按来源组织知识，检索背景并维护可追溯的笔记。"},
    "macos-upgrade-audit": {"name": "Mac 升级评估", "description": "核对系统版本、兼容性和本机环境，再评估是否适合升级。"},
    "local-speech-to-text": {
        "name": "本机语音转文字",
        "description": "复用已有转写，或用已缓存的本机语音模型识别指定音频，再转换为简体中文。",
    },
    "local-math-knowledge": {
        "name": "本机数学题库",
        "description": "检索现有题库并回到原题与原解，保留出处；使用本机检索工具，不加载另一个模型。",
    },
    "local-small-tasks": {
        "name": "本机小任务",
        "description": "局部修改文件、处理小段代码和 SQLite 更新；保留指定内容，并核对实际结果。",
    },
    "hermes-multi-model-setup": {
        "name": "Hermes 多模型路由配置",
        "description": "配置 Hermes Agent 的多模型路由，让简单任务使用轻量模型、复杂任务交由高能力模型，并包含配置与验证步骤。",
    },
    "hermetic-package-install": {
        "name": "Hermes 隔离包安装",
        "description": "在 Hermes 的隔离 Python 环境中安装依赖，并处理系统级限制与依赖链。",
    },
    "latex-equation-to-image": {
        "name": "LaTeX 公式转 PNG 图片",
        "description": "使用 LaTeX 与 ImageMagick 将公式渲染为 PNG 图片，适合需要可视公式输出的场景。",
    },
}

for _slug, _name in {
    "approval": "审批", "apps": "妙搭应用", "attendance": "考勤", "base": "多维表格",
    "calendar": "日历", "contact": "通讯录", "doc": "云文档", "drive": "云空间",
    "event": "实时事件", "im": "消息", "mail": "邮箱", "markdown": "Markdown 文档",
    "meeting": "会议记录", "minutes": "会议纪要", "note": "笔记", "okr": "OKR",
    "openapi-explorer": "开放接口", "shared": "连接与授权", "sheets": "电子表格",
    "skill-maker": "技能创建", "slides": "演示文稿", "task": "任务", "vc": "视频会议",
    "vc-agent": "会议智能体", "whiteboard": "画板", "wiki": "知识库",
    "workflow-meeting-summary": "会议汇总", "workflow-standup-report": "日程与待办摘要",
}.items():
    ZH_CN_SKILL_METADATA[f"lark-{_slug}"] = {"name": f"飞书 · {_name}"}


class SkillError(RuntimeError):
    status_code = 400


class SkillValidationError(SkillError):
    status_code = 400


class SkillForbiddenError(SkillError):
    status_code = 403


class SkillNotFoundError(SkillError):
    status_code = 404


class SkillConflictError(SkillError):
    status_code = 409


def contains_cjk(value: str) -> bool:
    return bool(re.search(r"[\u3400-\u9fff]", str(value or "")))


def localized_skill_fields(record: Mapping[str, Any]) -> dict[str, str]:
    slug = str(record.get("command") or record.get("slug") or "").strip()
    raw_name = str(record.get("name") or slug or "未命名技能").strip()
    raw_description = str(record.get("description") or "").strip()
    localized = ZH_CN_SKILL_METADATA.get(slug, {})
    source_is_personal = record.get("source") == "viniper-user"
    if source_is_personal:
        display_name = raw_name
    elif localized.get("name"):
        display_name = str(localized["name"])
    elif contains_cjk(raw_name):
        display_name = raw_name
    else:
        # Preserve original non-CJK skill title verbatim with an explicit Chinese prefix.
        display_name = f"本地技能 · {raw_name}"
    if source_is_personal:
        display_description = raw_description
    elif localized.get("description"):
        display_description = str(localized["description"])
    elif contains_cjk(raw_description):
        display_description = raw_description
    else:
        display_description = (
            f"暂无中文简介。命令：/{slug or 'unknown'}；原始标题：{raw_name}。"
            "可打开详情查看原始说明。"
        )
    source = str(record.get("source") or record.get("category") or "local")
    return {
        "display_name": display_name,
        "display_description": display_description,
        "display_category": SOURCE_DISPLAY_NAMES.get(source, "本地技能"),
    }


def skill_name_from_path(path: Path) -> str:
    return path.parent.name if path.name.lower() == "skill.md" else path.stem


def skill_metadata(content: str) -> dict[str, str]:
    metadata: dict[str, str] = {}
    in_frontmatter = False
    delimiter_count = 0
    for raw in content.splitlines():
        line = raw.strip()
        if line == "---":
            delimiter_count += 1
            if delimiter_count == 1:
                in_frontmatter = True
                continue
            break
        if not in_frontmatter or ":" not in line:
            continue
        key, value = line.split(":", 1)
        key = key.strip()
        if key in {"name", "description"}:
            raw_value = value.strip()
            if raw_value.startswith('"'):
                try:
                    decoded = json.loads(raw_value)
                    if isinstance(decoded, str):
                        metadata[key] = decoded
                        continue
                except ValueError:
                    pass
            metadata[key] = raw_value.strip("\"'")
    return metadata


def skill_aliases(skill: Mapping[str, Any]) -> set[str]:
    filename_stem = str(skill.get("slug") or Path(str(skill.get("filename") or "")).stem)
    command = str(skill.get("command") or "")
    display_name = str(skill.get("name") or "")
    aliases = {command, filename_stem, display_name}
    if "_" in filename_stem:
        aliases.add(filename_stem.split("_", 1)[1])
    normalized: set[str] = set()
    for alias in aliases:
        value = alias.strip().lower()
        if value:
            normalized.add(value)
            normalized.add(value.replace(" ", "-"))
    return normalized


class SkillCatalogStore:
    def __init__(
        self,
        *,
        app_dir: Path,
        base_dir: Path,
        data_dir: Path,
        source_roots: Iterable[tuple[str, Path]],
        normalize_mode: Callable[[Any], str],
        cache_ttl_seconds: float = 30.0,
    ) -> None:
        self.app_dir = app_dir
        self.base_dir = base_dir
        self.data_dir = data_dir
        self.source_roots = list(source_roots)
        self.normalize_mode = normalize_mode
        self.cache_ttl_seconds = cache_ttl_seconds
        self._cache: dict[str, dict[str, Any]] = {}

    def invalidate(self) -> None:
        self._cache.clear()

    def roots_for_mode(self, mode: str = "viniper", workdir: str = "") -> list[tuple[str, Path]]:
        roots: list[tuple[str, Path]] = []
        if workdir:
            roots = [
                ("workspace-agents", Path(workdir).expanduser() / ".agents" / "skills"),
                ("workspace-codex", Path(workdir).expanduser() / ".codex" / "skills"),
            ]
        non_builtin = [item for item in self.source_roots if item[0] != "built-in"]
        builtin = [item for item in self.source_roots if item[0] == "built-in"]
        return roots + [("viniper-user", self.data_dir / "skills")] + non_builtin + builtin

    def unique_dirs(self, mode: str = "viniper", workdir: str = "") -> list[Path]:
        seen: set[str] = set()
        dirs: list[Path] = []
        for _source, path in self.roots_for_mode(mode, workdir):
            try:
                key = str(path.resolve())
            except Exception:
                key = str(path)
            if key in seen:
                continue
            seen.add(key)
            dirs.append(path)
        return dirs

    def unique_source_roots(self, mode: str = "viniper", workdir: str = "") -> list[tuple[str, Path]]:
        seen: set[str] = set()
        roots: list[tuple[str, Path]] = []
        for source, path in self.roots_for_mode(mode, workdir):
            try:
                key = str(path.resolve()).lower()
            except Exception:
                key = str(path).lower()
            if key in seen:
                continue
            seen.add(key)
            roots.append((source, path))
        return roots

    def source_for_path(self, path: Path, mode: str = "viniper", workdir: str = "") -> tuple[str, Path]:
        try:
            resolved = path.resolve()
        except Exception:
            resolved = path
        for source, root in self.unique_source_roots(mode, workdir):
            try:
                if path.absolute().is_relative_to(root.absolute()) or resolved == root.resolve() or root.resolve() in resolved.parents:
                    return source, root
            except Exception:
                continue
        return "local", path.parent

    def id_from_path(self, path: Path, mode: str = "viniper", workdir: str = "") -> str:
        source, root = self.source_for_path(path, mode, workdir)
        try:
            relative = path.absolute().relative_to(root.absolute()).as_posix()
        except Exception:
            relative = path.name
        return f"{source}:{relative}"

    def display_path(self, path: Path, mode: str = "viniper", workdir: str = "") -> str:
        source, root = self.source_for_path(path, mode, workdir)
        try:
            return f"{source}/{path.absolute().relative_to(root.absolute()).as_posix()}"
        except Exception:
            pass
        for candidate_root in (self.app_dir, self.base_dir):
            try:
                return str(path.relative_to(candidate_root))
            except ValueError:
                continue
        return str(path)

    def list_files(self, mode: str = "viniper", workdir: str = "") -> list[Path]:
        files: list[Path] = []
        seen: set[str] = set()
        commands: set[str] = set()
        for directory in self.unique_dirs(mode, workdir):
            if not directory.exists():
                continue
            candidates = sorted(
                [
                    *(p for p in directory.iterdir() if p.is_file() and p.suffix.lower() == ".md"),
                    *(p for p in directory.glob("*/SKILL.md") if p.is_file()),
                ],
                key=lambda item: str(item).lower(),
            )
            for path in candidates:
                try:
                    key = str(path.resolve())
                except Exception:
                    key = str(path)
                command = skill_name_from_path(path).casefold()
                if key in seen or command in commands:
                    continue
                seen.add(key)
                commands.add(command)
                files.append(path)
        return files

    def list_skills(self, mode: str = "viniper", workdir: str = "", *, refresh: bool = False) -> list[dict[str, Any]]:
        selected_mode = self.normalize_mode(mode)
        cache_key = f"{selected_mode}:{workdir}" if workdir else selected_mode
        cache = self._cache.setdefault(cache_key, {"time": 0.0, "items": []})
        now = time.time()
        if not refresh and now - float(cache["time"]) < self.cache_ttl_seconds:
            return cache["items"]

        skills: list[dict[str, Any]] = []
        for path in self.list_files(selected_mode, workdir):
            record_id = self.id_from_path(path, selected_mode, workdir)
            source, _root = self.source_for_path(path, selected_mode, workdir)
            name = skill_name_from_path(path)
            title = name
            desc = ""
            content = path.read_text(encoding="utf-8", errors="replace")
            metadata = skill_metadata(content)
            command = name
            if metadata.get("name"):
                title = metadata["name"]
            if metadata.get("description"):
                desc = metadata["description"][:180]
            found_title = bool(metadata.get("name"))
            for raw in content.splitlines():
                line = raw.strip()
                if line.startswith("# ") and not found_title:
                    title = line[2:].strip()
                    found_title = True
                elif not desc and line and not line.startswith("#") and not line.startswith("---"):
                    desc = line[:120]
                    break
            record: dict[str, Any] = {
                "id": record_id,
                "filename": path.name,
                "slug": name,
                "name": title,
                "command": command,
                "category": source,
                "description": desc,
                "path": self.display_path(path, selected_mode, workdir),
                "source": source,
                "mode": selected_mode,
                "absolute_path": str(path),
            }
            record.update(localized_skill_fields(record))
            record["availability"] = {
                "state": "available",
                "label": "Claude 原生" if selected_mode == "claude" else "Viniper Harness",
                "detail": "独立来源；不会同步到另一引擎。",
            }
            skills.append(record)

        cache["time"] = now
        cache["items"] = skills
        return skills

    def file_from_record(self, skill: Mapping[str, Any], mode: str = "viniper", workdir: str = "") -> Path | None:
        record_id = str(skill.get("id") or "").strip()
        if ":" in record_id:
            source, relative = record_id.split(":", 1)
            for candidate_source, root in self.unique_source_roots(mode, workdir):
                if candidate_source != source:
                    continue
                try:
                    linked = root / relative
                    if self.normalize_mode(mode) == "viniper" and linked in self.list_files(mode, workdir):
                        return linked
                    candidate = linked.resolve()
                    if root.resolve() in candidate.parents and candidate.is_file() and candidate.suffix.lower() == ".md":
                        return candidate
                except Exception:
                    return None
            return None
        absolute = str(skill.get("absolute_path") or "").strip()
        if absolute:
            path = Path(absolute)
            if path.exists() and path.is_file():
                return path
        filename = str(skill.get("filename") or "").strip()
        if filename:
            for directory in self.unique_dirs(mode):
                for candidate in (
                    directory / filename,
                    directory / str(skill.get("id") or "") / filename,
                    directory / str(skill.get("id") or "") / "SKILL.md",
                ):
                    if candidate.exists() and candidate.is_file():
                        return candidate
        return None

    def is_editable(self, skill: Mapping[str, Any], path: Path, workdir: str = "") -> bool:
        roots = dict(self.unique_source_roots("viniper", workdir))
        root = roots.get(str(skill.get("source") or ""))
        if not root or str(skill.get("source") or "") not in EDITABLE_SOURCES:
            return False
        # Managed links remain owned by their package. Only modify ordinary files in the registered root.
        return (
            path.resolve() == path.absolute()
            and path.is_relative_to(root)
            and path.is_file()
            and not path.resolve().is_relative_to(self.app_dir.resolve())
            and os.access(path, os.W_OK)
            and os.access(path.parent, os.W_OK)
        )

    def resolve_registered(
        self,
        filename: str,
        *,
        mode: str = "viniper",
        workdir: str = "",
        skills: Iterable[Mapping[str, Any]] | None = None,
    ) -> tuple[Mapping[str, Any], Path]:
        if not filename or not filename.endswith(".md"):
            raise SkillValidationError("invalid skill filename")
        catalog = list(skills) if skills is not None else self.list_skills(mode, workdir)
        skill = next((item for item in catalog if item.get("id") == filename), None)
        path = self.file_from_record(skill, mode, workdir) if skill else None
        if not skill or not path:
            raise SkillNotFoundError("skill not found")
        return skill, path

    def read_detail(
        self,
        filename: str,
        *,
        mode: str = "viniper",
        workdir: str = "",
        skills: Iterable[Mapping[str, Any]] | None = None,
    ) -> dict[str, Any]:
        skill, path = self.resolve_registered(filename, mode=mode, workdir=workdir, skills=skills)
        return {
            "editable": self.is_editable(skill, path, workdir),
            "id": filename,
            "filename": path.name,
            "source": str(skill.get("source") or ""),
            "display_name": str(skill.get("display_name") or ""),
            "display_description": str(skill.get("display_description") or ""),
            "display_category": str(skill.get("display_category") or ""),
            "mode": "viniper",
            "availability": copy.deepcopy(skill.get("availability") or {}),
            "content": path.read_text(encoding="utf-8", errors="replace"),
        }

    def create_personal(self, body: Any) -> dict[str, str]:
        values: dict[str, str] = {}
        for key, label, limit in (("name", "名称", 60), ("description", "适用场景", 180), ("instructions", "操作步骤", 24000)):
            value = body.get(key) if isinstance(body, Mapping) else None
            if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
                raise SkillValidationError(f"{label}需要 1 至 {limit} 个字符")
            values[key] = value.strip()
        if any(len(values[k].splitlines()) != 1 for k in ("name", "description")):
            raise SkillValidationError("名称和适用场景各占一行")
        slug = re.sub(r"[^\w-]+", "-", values["name"].casefold()).strip("-_")
        if not slug:
            raise SkillValidationError("名称中需要包含文字或数字")
        root = self.data_dir / "skills"
        root.mkdir(parents=True, exist_ok=True)
        directory = root / ("flow-" + slug)
        try:
            directory.mkdir()
        except FileExistsError as exc:
            raise SkillConflictError("已有同名技能，请换一个名称") from exc
        path = directory / "SKILL.md"
        pending = directory / ".pending"
        try:
            header = "\n".join(key + ": " + json.dumps(values[key], ensure_ascii=False) for key in ("name", "description"))
            pending.write_text("---\n" + header + "\n---\n\n" + values["instructions"] + "\n", encoding="utf-8")
            pending.replace(path)
        except OSError:
            pending.unlink(missing_ok=True)
            directory.rmdir()
            raise
        self.invalidate()
        return {"id": f"viniper-user:{directory.name}/SKILL.md", "name": values["name"]}

    def update_file(
        self,
        filename: str,
        body: Any,
        *,
        workdir: str = "",
        skills: Iterable[Mapping[str, Any]] | None = None,
    ) -> dict[str, bool]:
        if not isinstance(body, Mapping) or not isinstance(body.get("content"), str) or not body["content"].strip():
            raise SkillValidationError("技能说明不能为空")
        skill, path = self.resolve_registered(filename, mode="viniper", workdir=workdir, skills=skills)
        if not self.is_editable(skill, path, workdir):
            raise SkillForbiddenError("此技能由安装包或共享来源维护")
        original = path.read_bytes()
        if original.decode("utf-8").replace("\r\n", "\n") != body.get("original"):
            raise SkillConflictError("源文件已更改。请保留你的草稿，重新打开编辑页后合并。")
        content = body["content"].replace("\r\n", "\n")
        if b"\r\n" in original:
            content = content.replace("\n", "\r\n")
        fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".viniper-skill-")
        try:
            with os.fdopen(fd, "wb") as file:
                file.write(content.encode("utf-8"))
            shutil.copymode(path, temporary)
            if path.is_symlink() or path.read_bytes() != original:
                raise SkillConflictError("源文件已更改，请重新打开后合并")
            os.replace(temporary, path)
        finally:
            Path(temporary).unlink(missing_ok=True)
        self.invalidate()
        return {"ok": True}

    def expand_prompt(
        self,
        prompt: str,
        workdir: str = "",
        *,
        skills: Iterable[Mapping[str, Any]] | None = None,
    ) -> str:
        stripped = str(prompt or "").lstrip()
        if not stripped.startswith("/"):
            return prompt
        parts = stripped.split(maxsplit=2)
        if not parts:
            return prompt
        if parts[0].lower() == "/skill" and len(parts) >= 2:
            token = parts[1].lstrip("/").lower()
            rest = parts[2] if len(parts) >= 3 else ""
        else:
            token = parts[0].lstrip("/").lower()
            rest = stripped[len(parts[0]):].lstrip()

        catalog = list(skills) if skills is not None else self.list_skills("viniper", workdir)
        matched = next((skill for skill in catalog if token in skill_aliases(skill)), None)
        if not matched:
            return prompt
        path = self.file_from_record(matched, "viniper", workdir)
        if not path:
            return prompt
        try:
            content = path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            return prompt
        request = rest.strip() or "请按这个 skill 继续执行。"
        return (
            f"[网页端已展开本地技能说明文件: {matched.get('command') or matched.get('name')}]\n"
            "不要再调用 slash command，也不要检查当前可用 skill 列表；"
            "该技能说明已经完整粘贴在下方，请直接把它当作本次任务的专用操作规范，并严格按它处理用户请求。\n\n"
            "<skill>\n"
            f"{content}\n"
            "</skill>\n\n"
            "用户请求：\n"
            f"{request}"
        )

    def append_selected_skills(
        self,
        prompt: str,
        selected_ids: Iterable[str] | None,
        workdir: str = "",
        *,
        skills: Iterable[Mapping[str, Any]] | None = None,
    ) -> str:
        chosen = [str(skill_id) for skill_id in (selected_ids or []) if skill_id]
        if not chosen:
            return prompt
        catalog = list(skills) if skills is not None else self.list_skills("viniper", workdir)
        records = {str(item.get("id")): item for item in catalog}
        expanded = prompt
        for skill_id in chosen:
            record = records.get(skill_id)
            path = self.file_from_record(record, "viniper", workdir) if record else None
            if path:
                expanded += f"\n\n[本任务选用技能：{path.resolve()}；相对文件以该技能目录为基准]\n" + path.read_text(encoding="utf-8")
        return expanded
