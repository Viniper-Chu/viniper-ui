"""Persistent Viniper-wide Agent instructions stored under the active data root."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from pathlib import Path
from os import fstat
from threading import Lock
from typing import Any

from atomic_file import atomic_text_writer


@dataclass(frozen=True)
class AgentInstructionsSnapshot:
    path: str
    content: str
    exists: bool
    updated_at: float | None

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


class InstructionConflict(ValueError):
    def __init__(self, current):
        super().__init__("规则已在其他位置修改，请核对磁盘版本。")
        self.current = current


class AgentInstructionsStore:
    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._writes = Lock()

    def read(self) -> AgentInstructionsSnapshot:
        try:
            with self.path.open(encoding="utf-8") as stream:
                return AgentInstructionsSnapshot(str(self.path), stream.read(), True, fstat(stream.fileno()).st_mtime)
        except FileNotFoundError:
            return AgentInstructionsSnapshot(str(self.path), "", False, None)

    def write(self, content: str, *, original: str | None = None) -> AgentInstructionsSnapshot:
        with self._writes:
            if original is not None:
                current = self.read()
                if current.exists and current.content == content:
                    return current
                if current.content != original:
                    raise InstructionConflict(current.content)
            with atomic_text_writer(self.path) as stream:
                stream.write(content)
            return self.read()


__all__ = ["AgentInstructionsSnapshot", "AgentInstructionsStore", "InstructionConflict"]
