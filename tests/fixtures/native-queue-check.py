"""Exercise the desktop queue using real files and isolated write failures."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "resources/viniper-ui"))
from agent_queue import AgentQueueStore, QueueStorageError
from atomic_file import write_json


class QueueContract(unittest.TestCase):
    def setUp(self):
        residue = Path.cwd() / "codex/运行残留"
        residue.mkdir(parents=True, exist_ok=True)
        directory = tempfile.TemporaryDirectory(dir=residue)
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "queue.json"
        self.store = AgentQueueStore(self.path)

    def test_failed_writes_do_not_change_work_or_its_owner(self):
        first = self.store.enqueue("s", "原文")
        other = self.store.enqueue("other", "隔离")
        original = self.path.read_bytes()
        for operation in (lambda: self.store.enqueue("s", "未保存"),
                          lambda: self.store.edit("s", first["id"], "未保存"),
                          lambda: self.store.cancel("s", first["id"]),
                          lambda: self.store.pause_pending("s")):
            with patch("agent_queue.write_json", side_effect=OSError("fixture write rejected")):
                with self.assertRaises(OSError):
                    operation()
            self.assertEqual(self.store.list("s"), [first])
            self.assertEqual(self.store.list("other"), [other])
            self.assertEqual(self.path.read_bytes(), original)

    def test_restart_uses_session_receipts_and_never_replays_an_uncertain_head(self):
        delivered = self.store.enqueue("a", "same")
        uncertain = self.store.enqueue("b", "same")
        later = self.store.enqueue("b", "next")
        for sid in ("a", "b"):
            self.store.claim_next(sid)
        recovered = AgentQueueStore(self.path, delivered_ids=lambda sid: {delivered["id"]})
        self.assertEqual(recovered.list("a"), [])
        self.assertEqual([r["status"] for r in recovered.list("b")], ["unconfirmed", "paused"])
        self.assertIsNone(recovered.claim_next("b"))
        recovered.retry("b", uncertain["id"])
        with patch("agent_queue.write_json", side_effect=OSError("fixture claim rejection")):
            with self.assertRaises(OSError):
                recovered.claim_next("b")
        self.assertEqual(recovered.claim_next("b")["id"], uncertain["id"])
        with patch("agent_queue.write_json", side_effect=OSError("fixture ack rejection")):
            with self.assertRaises(OSError):
                recovered.mark_started("b", uncertain["id"])
        self.assertEqual(recovered.list("b")[0]["id"], later["id"])
        self.assertEqual(recovered.claim_next("b")["id"], later["id"])
        recovered.pause_dispatch("b", later["id"])
        self.assertEqual(recovered.list("b")[0]["status"], "paused")

    def test_lost_write_receipt_reuses_the_persisted_fifo(self):
        def lost(*args, **kwargs):
            write_json(*args, **kwargs)
            raise OSError("acknowledgement lost after replacement")

        with patch("agent_queue.write_json", side_effect=lost):
            first = self.store.enqueue("one", "第一次")
        with patch("agent_queue.write_json", side_effect=lost), patch.object(
                self.store, "_load", side_effect=QueueStorageError("暂时无法回读")):
            with self.assertRaises(QueueStorageError):
                self.store.edit("one", first["id"], "已保存的新内容")
        second = self.store.enqueue("other", "下一条")
        self.assertEqual(self.store.list("one")[0]["text"], "已保存的新内容")
        self.assertEqual(json.loads(self.path.read_text())["sessions"]["other"][0]["id"], second["id"])
        with patch("agent_queue.write_json", side_effect=lost):
            claimed = self.store.claim_next("one")
            self.store.mark_started("one", claimed["id"])
        self.assertEqual(self.store.list("one"), [])
        self.assertEqual(AgentQueueStore(self.path).list("one"), [])

    def test_claim_without_a_returned_item_cannot_stall_or_reset_another_dispatch(self):
        first = self.store.enqueue("one", "等待真实交接")
        active = self.store.enqueue("other", "已交给执行器")
        self.store.claim_next("other")
        def uncertain(*args, **kwargs):
            write_json(*args, **kwargs)
            raise OSError("lost claim receipt")
        with patch("agent_queue.write_json", side_effect=uncertain), patch.object(
                self.store, "_load", side_effect=QueueStorageError("暂时无法回读")):
            with self.assertRaises(QueueStorageError):
                self.store.claim_next("one")
        self.assertEqual(self.store.list("one")[0]["status"], "queued")
        self.assertEqual(self.store.list("other")[0]["status"], "dispatching")
        self.assertEqual(self.store.claim_next("one")["id"], first["id"])
        self.store.mark_started("one", first["id"])
        self.store.mark_started("other", active["id"])
        self.assertIsNone(self.store.claim_next("one"))

    def test_unreadable_queue_remains_intact(self):
        for raw in ('{"sessions":', '{"sessions":{"a":"broken"}}', '[]', '{"version":2,"sessions":{}}'):
            self.path.write_text(raw)
            with self.assertRaises(Exception):
                AgentQueueStore(self.path).enqueue("s", "不要覆盖旧消息")
            self.assertEqual(self.path.read_text(), raw)

    def test_unrelated_data_and_forward_fields_survive_an_edit(self):
        first = self.store.enqueue("s", "first")
        old = json.loads(self.path.read_text())
        old["future"] = {"keep": True}
        old["sessions"]["s"][0]["future"] = "attached"
        self.path.write_text(json.dumps(old))
        reopened = AgentQueueStore(self.path)
        reopened.edit("s", first["id"], "second")
        data = json.loads(self.path.read_text())
        self.assertEqual(data["future"], old["future"])
        self.assertEqual(data["sessions"]["s"][0]["future"], "attached")


if __name__ == "__main__":
    unittest.main()
