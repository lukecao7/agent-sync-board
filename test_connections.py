"""Exercise the connection workflow without credentials, user's launchd or a network remote."""
import io
import json
import sys
from contextlib import redirect_stdout
import subprocess
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from helper import agent_sync_helper as helper
from helper import install_helper as installer


class Connections(unittest.TestCase):
    slug = "alice/agent-sync-data"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.bare = self.root / "remote.git"
        self.first = self.root / "first"
        self.second = self.root / "second"
        for home in (self.first, self.second):
            (home / ".claude/skills").mkdir(parents=True)
        self.login = "alice"
        self.private = True
        self.fail = ""
        original = helper.run_cmd

        def stub(args, cwd=None, **kwargs):
            def result(out="", error=""):
                return subprocess.CompletedProcess(args, int(bool(error)), out, error)
            if args[0] == "scutil" and "--get" in args:
                return result("MacBook Pro")
            if args[0] == "gh":
                if "user" in args:
                    return result(self.login)
                if "user/repos" in args:
                    self.assertIn("private=true", args)
                    return original(["git", "init", "--bare", "-b", "main", str(self.bare)])
                self.assertIn("repos/" + self.slug, args)
                if not self.bare.is_dir():
                    return result(error="HTTP 404")
                return result(json.dumps({"full_name": self.slug, "private": self.private, "permissions": {"push": True}}))
            if "clone" in args:
                self.assertEqual(args[-2], f"https://github.com/{self.slug}.git")
                args = [*args[:-2], str(self.bare), args[-1]]
            if "get-url" in args:
                self.assertEqual(original(args, cwd=cwd).stdout.strip(), str(self.bare))
                return result(f"https://github.com/{self.slug}.git")
            if self.fail and "push" in args and self.fail in args[-1]:
                return result(error="permission denied")
            return original(args, cwd=cwd, **kwargs)
        mock = patch.object(helper, "run_cmd", side_effect=stub)
        mock.start()
        self.addCleanup(mock.stop)

    def connect(self, home, first=False):
        prompts = helper.build_user_prompts(github_repo=None if first else self.slug)
        text = prompts["enable_cross_device" if first else "join_second_device"]
        args = text.split("agent_sync_helper.py ", 1)[1].split(chr(96), 1)[0].split()
        output = io.StringIO()
        with patch.object(Path, "home", return_value=home), patch.object(sys, "argv", ["agent_sync_helper.py", *args]), redirect_stdout(output):
            code = helper.main()
        result = json.loads(output.getvalue())
        self.assertEqual(code, 0 if result["ok"] else 1)
        return result

    def check(self, result):
        self.assertTrue(result["ok"], result.get("error"))
        return result

    def test_join_rename_and_bidirectional_sync(self):
        a, b = self.first, self.second
        skill = a / ".claude/skills/example/SKILL.md"
        skill.parent.mkdir()
        skill.write_text("---\ndescription: example\n---\nTest content.\n")
        rules = a / ".claude/CLAUDE.md"
        rules.write_text("# Test rules\n- Confirm before publishing.\n")
        first = self.check(self.connect(a, first=True))
        self.assertTrue(first["ledger"]["pushed"])
        second = self.check(self.connect(b))
        self.assertEqual(second["connected_peers"], [first["device"]])
        self.assertEqual(first["device"], second["device"])
        self.assertNotEqual(first["ledger"]["device_id"], second["ledger"]["device_id"])
        initial = helper.build_board_state(home=b, fetch_remote=True)
        self.assertEqual(len(initial["devices"]), 2)
        self.assertNotIn("digest", initial["devices"][1]["rules"])
        self.assertFalse((b / ".claude/skills/example").exists())
        runtime = helper.HelperRuntime(b, 0)
        self.assertFalse(runtime.rename_device(" ", False)["ok"])
        self.assertFalse(runtime.rename_device("x" * 41, False)["ok"])
        self.check(runtime.rename_device("工作 Mac", False))
        with ThreadPoolExecutor(max_workers=2) as pool:
            for result in pool.map(lambda h: helper.publish_snapshot_to_ledger(home=h, force=True), (a, b)):
                self.check(result)
        peer = helper.build_board_state(home=a, fetch_remote=True)["devices"][1]["device"]
        self.assertEqual(peer["display_name"], "工作 Mac")
        self.assertEqual(peer["id"], second["ledger"]["device_id"])
        self.assertEqual(self.check(runtime.rename_device(None, True))["display_name"], first["device"])

        def action(home, action, kind, name):
            return self.check(helper.execute_action(home=home, repo=home / ".agent-sync/repo", action=action,
                                                    kind=kind, item_id=name))
        action(a, "push", "skill", "example")
        action(b, "pull", "skill", "example")
        dest = b / ".claude/skills/example/SKILL.md"
        self.assertEqual(dest.read_text(), skill.read_text())
        dest.write_text("Updated on the second Mac\n")
        preview = helper.HelperRuntime(a, 0).preview(action="push", kind="skill", item_id="example")
        action(b, "push", "skill", "example")
        stale = helper.execute_action(home=a, repo=a / ".agent-sync/repo", action="push", kind="skill",
                                      item_id="example", expected_revision=preview["revision"])
        self.assertFalse(stale["ok"])
        self.assertIn("预览后", stale["error"])
        action(a, "pull", "skill", "example")
        self.assertEqual(skill.read_text(), "Updated on the second Mac\n")
        action(a, "push", "rule", "global-rules")
        self.assertEqual(helper.git_read_ref_blob(a / ".agent-sync/repo", "origin/main", "skills/example/SKILL.md"),
                         dest.read_bytes())
        action(b, "pull", "rule", "global-rules")
        self.assertIn("Confirm before publishing.", (b / ".claude/CLAUDE.md").read_text())

    def _prepare_pair(self):
        a, b = self.first, self.second
        self.check(self.connect(a, first=True))
        self.check(self.connect(b))
        src = a / ".claude/skills/report-kit/SKILL.md"
        src.parent.mkdir()
        src.write_text("---\ndescription: weekly report\n---\nReport\n")
        (src.parent / "模板.md").write_text("Weekly review")
        for device, verb in ((a, "push"), (b, "pull")):
            self.check(helper.execute_action(home=device, repo=device / ".agent-sync/repo", action=verb,
                                             kind="skill", item_id="report-kit"))
        return src, b / ".claude/skills/report-kit/SKILL.md"

    def _confirm(self, home, action, name="report-kit"):
        rt = helper.HelperRuntime(home, 0)
        plan = rt.preview(action=action, kind="skill", item_id=name)
        self.assertFalse(plan["read_only_plan"], plan.get("summary"))
        return rt.apply(action=action, kind="skill", item_id=name, expected_revision=plan["revision"])

    def test_confirmed_deletion_requires_manual_peer_and_can_restore(self):
        a, b = self.first, self.second
        source, peer = self._prepare_pair()
        before = peer.read_bytes()
        self.assertFalse(helper.HelperRuntime(a, 0).apply(action="delete", kind="skill", item_id="report-kit")["ok"])
        self.assertTrue(source.exists())
        self.fail = "refs/heads/main"
        self.assertFalse(self._confirm(a, "delete")["ok"])
        self.assertEqual(source.read_bytes(), before)
        self.fail = ""
        self.check(self._confirm(a, "delete"))
        self.assertFalse(source.exists())
        self.assertIsNone(helper.git_read_ref_blob(self.bare, "main", "skills/report-kit/SKILL.md"))
        local = helper.build_board_state(home=a, fetch_remote=True)
        self.assertEqual(len(local["deleted_skills"]), 1)
        self.assertTrue(local["deleted_skills"][0]["recoverable"])
        self.assertFalse(local["deleted_skills"][0]["pending"])
        other = helper.build_board_state(home=b, fetch_remote=True)
        self.assertTrue(other["deleted_skills"][0]["pending"])
        self.assertEqual(peer.read_bytes(), before)
        self.assertTrue(other["cross_device_diff"]["unified_skills"][0]["pending_delete"])
        self.assertIsNotNone(other["cross_device_diff"]["unified_skills"][0]["local"])
        self.assertTrue(helper.HelperRuntime(b, 0).preview(action="push", kind="skill", item_id="report-kit")["read_only_plan"])
        self.assertIsNone(helper.HelperRuntime(b, 0).preview(action="push", kind="bundle", item_id="all-local"))
        peer.write_text("my local changes")
        self.assertTrue(helper.HelperRuntime(b, 0).preview(action="accept_delete", kind="skill", item_id="report-kit")["read_only_plan"])
        self.assertEqual(peer.read_text(), "my local changes")
        peer.write_bytes(before)
        self.check(self._confirm(b, "accept_delete"))
        self.assertFalse(peer.exists())
        self.check(self._confirm(a, "restore"))
        self.assertEqual(source.read_bytes(), before)
        self.assertEqual((source.parent / "模板.md").read_text(), "Weekly review")
        self.assertFalse(peer.exists())
        self.assertFalse(helper.build_board_state(home=b, fetch_remote=True)["deleted_skills"])
        self.check(helper.execute_action(home=b, repo=b / ".agent-sync/repo", action="pull",
                                         kind="skill", item_id="report-kit"))
        self.assertEqual(peer.read_bytes(), before)
        self.assertFalse(helper.can_restore(self.bare, {"previous": "a"*40, "name": "report-kit"}, "main"))


    def test_external_removal_requires_stable_evidence_and_skips_missing_root(self):
        a, b = self.first, self.second
        source, peer = self._prepare_pair()
        target = source.parent.resolve()
        parent = target.parent
        saved = self.root / "detached"
        parent.rename(saved)
        self.check(helper.publish_snapshot_to_ledger(home=a, force=True))
        saved.rename(parent)
        receipt = helper.managed_receipt(a, "report-kit")
        self.assertNotIn("missing_since", json.loads(receipt.read_text()))
        target.rename(saved)
        self.check(helper.publish_snapshot_to_ledger(home=a, force=True))
        self.assertTrue(helper.git_read_ref_blob(self.bare, "main", "skills/report-kit/SKILL.md"))
        saved.rename(target)
        self.check(helper.publish_snapshot_to_ledger(home=a, force=True))
        self.assertNotIn("missing_since", json.loads(receipt.read_text()))
        target.rename(saved)
        self.check(helper.publish_snapshot_to_ledger(home=a, force=True))
        state = json.loads(receipt.read_text())
        state["missing_since"] -= 31
        receipt.write_text(json.dumps(state))
        self.check(helper.publish_snapshot_to_ledger(home=a, force=True))
        self.assertIsNone(helper.git_read_ref_blob(self.bare, "main", "skills/report-kit/SKILL.md"))
        self.assertTrue(peer.exists())
        self.check(self._confirm(a, "restore"))
        self.assertEqual(source.read_bytes(), peer.read_bytes())

    def test_no_false_positive_or_wrong_account(self):
        self.assertFalse(self.connect(self.second)["ok"])
        self.assertFalse(self.bare.exists())
        self.fail = "sync-ledger"
        self.assertFalse(self.connect(self.first, first=True)["ok"])
        self.assertEqual(helper.load_config(self.first)["mode"], "local")
        self.assertFalse(self.connect(self.second)["ok"])
        self.fail = ""
        self.check(self.connect(self.first, first=True))
        self.login = "bob"
        self.assertFalse(self.connect(self.second)["ok"])
        self.login = "alice"
        self.private = False
        self.assertFalse(self.connect(self.second)["ok"])
        self.assertEqual(helper.load_config(self.second)["mode"], "local")
        self.assertFalse(helper.publish_snapshot_to_ledger(home=self.first, force=True)["ok"])

    def test_mac_permission_denial_preserves_existing_install(self):
        existing = self.first / ".agent-sync/bin/agent_sync_helper.py"
        existing.parent.mkdir(parents=True)
        existing.write_text("previous")
        with patch.object(installer.sys, "platform", "darwin"), \
                patch.object(installer.tempfile, "NamedTemporaryFile", side_effect=PermissionError("Operation not permitted")), \
                patch.object(installer, "_stop_existing_daemons") as stop, patch.object(installer, "_install_files") as files:
            with self.assertRaisesRegex(RuntimeError, "终端"):
                installer.install_helper(home=self.first)
            stop.assert_not_called()
            files.assert_not_called()
        self.assertEqual(existing.read_text(), "previous")

    def test_old_service_with_healthy_api_but_404_is_rejected(self):
        class Legacy(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.send_response(200 if self.path == "/health" else 404)
                self.end_headers()
                self.wfile.write(json.dumps({"ok": True, "service": "agent-sync-helper",
                                             "device_id": "mac", "helper_version": helper.HELPER_VERSION}).encode())

        with ThreadingHTTPServer(("127.0.0.1", 0), Legacy) as old:
            threading.Thread(target=old.serve_forever, daemon=True).start()
            try:
                with self.assertRaisesRegex(RuntimeError, "404"):
                    installer._verify_running(old.server_port, helper, {"device_id": "mac"}, self.root, attempts=1)
            finally:
                old.shutdown()

    def test_new_install_serves_checked_page_and_assets(self):
        res = installer.install_helper(home=self.first, skip_launchctl=True)
        server, runtime = helper.create_helper_server(self.first, 0)
        with server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                health = installer._verify_running(server.server_port, helper, runtime.cfg, runtime.web_dir, attempts=1)
                self.assertEqual(health["device_id"], res["device"]["id"])
            finally:
                server.shutdown()
