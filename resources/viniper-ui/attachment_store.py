"""Store one submitted attachment batch and resolve its public file references."""
import base64
from contextlib import contextmanager
import re
import shutil
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote


class InvalidAttachment(Exception):
    pass


class AttachmentTooLarge(InvalidAttachment):
    pass


def format_bytes(size: int) -> str:
    value = float(max(size, 0))
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return f"{value:.1f} {unit}" if unit != "B" else f"{int(value)} B"
        value /= 1024
    return f"{int(size)} B"


def safe_attachment_filename(name: Any) -> str:
    original = Path(str(name or "attachment.bin").replace("\\", "/")).name
    suffix = Path(original).suffix
    suffix = suffix if re.fullmatch(r"\.[A-Za-z0-9]{1,12}", suffix) else ""
    stem = original[:-len(suffix)] if suffix else original
    stem = re.sub(r"[^\w. -]+", "_", stem).strip(" ._") or "attachment"
    # Reserve bytes for the extension even for a long, multi-byte original name.
    stem = stem.encode("utf-8")[:120-len(suffix)].decode("utf-8", "ignore")
    return stem + suffix


def stored_component(filename):
    return bool(filename and filename not in (".", "..") and Path(filename).name == filename and "\\" not in filename)


class StagedAttachments:
    """Publish a whole submission by directory rename once its owner confirms it."""
    def __init__(self, store, name, pending_name, id_length):
        self.store = store
        self.name = name
        self.pending_name = pending_name
        self.identifier = re.compile(rf"[0-9a-f]{{{id_length}}}")
        self.filename = re.compile(rf"^({self.identifier.pattern})-[1-9][0-9]*_")

    @property
    def pending(self):
        directory = self.store.root / self.pending_name
        if directory.is_symlink():
            raise OSError("附件暂存根目录身份不符")
        return directory

    def has_pending(self, filename=None):
        if filename is not None:
            group = self.filename.match(filename)
            return bool(group and (self.pending / group[1]).is_dir())
        return self.pending.is_dir() and any(self.pending.iterdir())

    def directory(self, session_id, key):
        return self.store.directory(session_id) / f"{self.name}-{key}"

    def prepare(self, key, session_id, raw_items):
        if not raw_items:
            return []
        if not self.identifier.fullmatch(key):
            raise ValueError("invalid attachment submission id")
        target = self.directory(session_id, key)
        if target.exists() or not target.resolve().is_relative_to(self.store.root.resolve()):
            raise OSError("附件目录已占用或不在本应用内")
        pending = self.pending / key
        pending.mkdir(parents=True, exist_ok=False)
        try:
            with self.store._batch(pending, target, raw_items, submission=key) as records:
                return records
        except BaseException:
            pending.rmdir()
            raise

    def pending_ids(self):
        if not self.pending.is_dir():
            return ()
        return tuple(p.name for p in self.pending.iterdir() if self.identifier.fullmatch(p.name))

    def recover(self, catalog):
        for key in self.pending_ids():
            self.finish(key, catalog.get(key))

    def finish(self, key, row):
        pending = self.pending / key
        if not pending.exists():
            return
        if pending.is_symlink() or not pending.is_dir():
            raise OSError("附件暂存目录异常")
        entries = list(pending.iterdir())
        if any(file.is_symlink() or not file.is_file() or not file.name.startswith(key + "-")
               or not self.filename.match(file.name) for file in entries):
            raise OSError("附件暂存目录含有未知文件")
        if row is None:
            for file in entries:
                file.unlink()
            pending.rmdir()
            return
        if row.get("id") != key or not row.get("session_id"):
            raise OSError("附件归属无法确认")
        target = self.directory(row["session_id"], key)
        expected = {(item["filename"], item["size"], item["path"]) for item in row.get("attachments", [])}
        observed = {(file.name, file.stat().st_size, str((target / file.name).resolve())) for file in entries}
        if expected != observed or target.exists() or not target.resolve().is_relative_to(self.store.root.resolve()):
            raise OSError("附件与已提交记录不一致")
        target.parent.mkdir(parents=True, exist_ok=True)
        pending.rename(target)


class AttachmentStore:
    def __init__(self, root, per_file_limit, batch_limit):
        self.root = root
        self.per_file_limit = per_file_limit
        self.batch_limit = batch_limit
        self.goals = StagedAttachments(self, "goal", ".pending-goals", 12)
        self.queue = StagedAttachments(self, "queue", ".pending-queue", 32)
        self.runs = StagedAttachments(self, "run", ".pending-runs", 24)

    def directory(self, session_id):
        return self.root / safe_attachment_filename(session_id)

    def remove_session(self, session_id, owners):
        """Remove private uploads and retain the storage units still referenced by saved goals."""
        directory = self.directory(session_id)
        root = directory.resolve()
        keep = set()
        for owner, items in owners:
            if not owner:
                raise OSError("目标附件缺少所属会话")
            if self.directory(owner) != directory:
                continue
            if not isinstance(items, list):
                raise OSError("目标附件清单无效")
            for item in items:
                path = item.get("path") if isinstance(item, dict) else None
                if not isinstance(path, str) or not Path(path).is_absolute():
                    raise OSError("目标附件路径未确认")
                try:
                    relative = Path(path).relative_to(root)
                except ValueError as exc:
                    raise OSError("目标附件与所属目录不符") from exc
                if not relative.parts or ".." in relative.parts:
                    raise OSError("目标附件与所属目录不符")
                # Older uploads are individual files; staged submissions own a directory per batch.
                keep.add(relative.parts[0])

        if self.root.is_symlink() or (directory.is_symlink() and keep):
            raise OSError("会话附件目录身份不符")
        if directory.is_symlink():
            directory.unlink()
        elif directory.is_dir():
            if not keep:
                shutil.rmtree(directory)
                return True
            retained = False
            for entry in directory.iterdir():
                if entry.name in keep:
                    retained = True
                elif entry.is_symlink() or entry.is_file():
                    entry.unlink()
                elif entry.is_dir():
                    shutil.rmtree(entry)
                else:
                    raise OSError("会话附件目录含有未识别的文件")
            if retained:
                return False
            directory.rmdir()
        elif directory.exists():
            raise OSError("会话附件目录身份不符")
        return True

    def save(self, session_id, raw_items):
        with self.batch(session_id, raw_items) as records:
            return records

    @contextmanager
    def batch(self, session_id, raw_items):
        directory = self.directory(session_id)
        with self._batch(directory, directory, raw_items) as records:
            yield records

    @contextmanager
    def _batch(self, directory, target, raw_items, *, submission=None):
        """Own the new files until the caller accepts them in its transaction."""
        if not raw_items:
            yield []
            return
        if not isinstance(raw_items, list):
            raise InvalidAttachment("attachments must be a list")
        directory.mkdir(parents=True, exist_ok=True)
        created, records = [], []
        total = 0
        try:
            for index, item in enumerate(raw_items, start=1):
                if not isinstance(item, dict):
                    raise InvalidAttachment(f"attachment {index} is invalid")
                name = str(item.get("name") or f"attachment-{index}.bin")
                encoded = str(item.get("data") or "")
                prefix = f"{submission}-{index}" if submission else uuid.uuid4().hex[:10]
                filename = f"{prefix}_{safe_attachment_filename(name)}"
                path = directory / filename
                with path.open("xb") as handle:
                    created.append(path)
                    size = self._write_content(handle, encoded, name, total)
                total += size
                records.append({"name": name, "type": str(item.get("type") or "application/octet-stream"),
                                "size": size, "filename": filename, "path": str((target / filename).resolve())})
            yield records
        except BaseException:
            for path in created:
                path.unlink(missing_ok=True)
            raise

    def _write_content(self, handle, encoded, name, total):
        offset = encoded.find(",") + 1 if encoded.startswith("data:") else 0
        end = len(encoded)

        def check_size(size):
            if size > self.per_file_limit:
                raise AttachmentTooLarge(f"attachment {name} is larger than {format_bytes(self.per_file_limit)}")
            if total + size > self.batch_limit:
                raise AttachmentTooLarge(f"attachments exceed {format_bytes(self.batch_limit)}")

        padding = 2 if encoded.endswith("==") else int(encoded.endswith("="))
        check_size(max(0, (end - offset) // 4 * 3 - padding))
        size = 0
        # A block contains whole Base64 quanta. Only the final block may use padding.
        while offset < end:
            stop = min(offset + 256 * 1024, end)
            block = encoded[offset:stop]
            if stop < end and "=" in block:
                raise InvalidAttachment(f"attachment {name} is not valid base64")
            try:
                content = base64.b64decode(block, validate=True)
            except ValueError as exc:
                raise InvalidAttachment(f"attachment {name} is not valid base64") from exc
            size += len(content)
            check_size(size)
            handle.write(content)
            offset = stop
        return size

    def resolve(self, session_id, filename):
        if not stored_component(filename):
            return None
        directory = self.directory(session_id).resolve()
        if not directory.is_relative_to(self.root.resolve()):
            return None
        path = directory / filename
        group = None
        if not path.is_file():
            for stage in (self.goals, self.queue, self.runs):
                group = stage.filename.match(filename)
                if group:
                    directory = stage.directory(session_id, group[1]).resolve()
                    if not directory.is_relative_to(self.directory(session_id).resolve()):
                        return None
                    path = directory / filename
                    break
        if not path.is_file():
            # Older transcript URLs shortened the already-prefixed stored filename a second time.
            prefix = group or re.match(r"^[0-9a-f]{10}_", filename)
            if not prefix:
                return None
            matches = [p for p in directory.glob(prefix.group() + "*") if p.is_file() and safe_attachment_filename(p.name) == filename]
            if len(matches) != 1:
                return None
            path = matches[0]
        target = path.resolve()
        return target if target.is_relative_to(directory) else None


def attachment_message_items(attachments: list[dict[str, Any]], session_id: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    safe_id = safe_attachment_filename(session_id)
    for item in attachments:
        message_item = {
            "name": item.get("name") or "attachment",
            "path": item.get("path") or "",
            "type": item.get("type") or "application/octet-stream",
            "size": int(item.get("size") or 0),
        }
        filename = str(item.get("filename") or "")
        if stored_component(filename):
            message_item["url"] = f"/api/attachments/{quote(safe_id, safe='')}/{quote(filename, safe='')}"
        items.append(message_item)
    return items
