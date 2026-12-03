"""Publish a complete UTF-8 host file by replacing it in the same directory."""

from __future__ import annotations

import json
import os
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, TextIO


@contextmanager
def atomic_text_writer(path: Path) -> Iterator[TextIO]:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".v-{uuid.uuid4().hex}.tmp")
    # Only clean up a file we successfully created. Keep the basename short
    # even when the target is a long Windows path.
    stream = temporary.open("x", encoding="utf-8")
    try:
        with stream:
            yield stream
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def write_json(path: Path, payload: Any, *, compact: bool = False, trailing_newline: bool = False) -> None:
    with atomic_text_writer(path) as stream:
        if compact:
            json.dump(payload, stream, ensure_ascii=False, separators=(",", ":"))
        else:
            json.dump(payload, stream, ensure_ascii=False, indent=2)
        if trailing_newline:
            stream.write("\n")
