"""Exercise the connection workflow without credentials, user's launchd or a network remote."""
import io
import json
import os
import plistlib
import sys
import time
from contextlib import redirect_stdout
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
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
        self.discovered_repos = None
        original = helper.run_cmd
        self._real_run_cmd = original

        def stub(args, cwd=None, **kwargs):
            def result(out="", error=""):
                return subprocess.CompletedProcess(args, int(bool(error)), out, error)
            if args[0] == "scutil" and "--get" in args:
                return result("MacBook Pro")
            if args[0] == "gh":
                if "graphql" in args:
                    nodes = self.discovered_repos
                    if nodes is None:
                        nodes = []
                        if self.bare.is_dir():
                            refs = original(["git", "show-ref", "--heads", "sync-ledger"], cwd=self.bare)
                            if refs.returncode == 0 and refs.stdout.strip():
                                nodes.append({
                                    "nameWithOwner": self.slug,
                                    "isArchived": False,
                                    "ref": {
                                        "name": "sync-ledger",
                                        "target": {
                                            "committedDate": "2026-12-15T12:00:00Z",
                                            "tree": {"entries": [{"name": "README.md"}, {"name": "devices"}]},
                                        },
                                    },
                                    "devicesTree": {"entries": [{"name": "mac-first.json"}]},
                                })
                    return result(json.dumps({"data": {"viewer": {"repositories": {"nodes": nodes}}}}))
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

    def review(self, home, stage):
        prompt = helper.build_user_prompts(github_repo=self.slug)[stage]
        self.assertIn("--review-setup", prompt)
        args = next(s for s in prompt.split(chr(96)) if "--review-setup" in s).split()[2:]
        output = io.StringIO()
        with patch.object(Path, "home", return_value=home), patch.object(sys, "argv", ["helper", *args]), redirect_stdout(output):
            self.assertEqual(helper.main(), 0)
        return self.check(json.loads(output.getvalue()))

    def test_setup_review_in_install_chat_preserves_private_files(self):
        a = self.first
        self.assertFalse(helper.setup_review(a)["ok"])
        (a / ".codex/skills/example").mkdir(parents=True)
        (a / ".claude/skills/example").mkdir()
        for tool in (".codex", ".claude"):
            (a / tool / "skills/example/SKILL.md").write_text("# Shared instructions")
            (a / tool / "skills/example/script.py").write_text(f"print('{tool}')")
        (a / ".claude/skills/protected").mkdir()
        (a / ".claude/skills/protected/SKILL.md").write_text("Sensitive file")
        (a / ".claude/skills/protected/.nosync").touch()
        (a / ".claude/CLAUDE.md").write_text("Confirm each time.")
        (a / ".codex/AGENTS.md").write_text("Save automatically.")
        fresh = installer.install_helper(home=a, skip_launchctl=True)
        self.assertFalse(fresh["upgraded"])
        report = self.review(a, "install_single")
        self.assertEqual(report["protected_count"], 1)
        self.assertEqual(len(report["skills"]), 1)
        self.assertEqual(report["skills"][0]["status"], "compare")
        self.assertEqual(len(report["skills"][0]["local_paths"]), 2)
        self.assertEqual(report["rules"]["status"], "compare")
        for private in ["print(", "Save automatically", "Sensitive file", "helper_token", str(a)]:
            self.assertNotIn(private, json.dumps(report))
        self.assertEqual((a / ".claude/CLAUDE.md").read_text(), "Confirm each time.")
        self.assertTrue(installer.install_helper(home=a, skip_launchctl=True)["upgraded"])
        (a / ".codex/skills/example/script.py").write_text("print('.claude')")
        (a / ".codex/AGENTS.md").write_text("Confirm each time.")
        clean = self.review(a, "install_single")
        self.assertEqual(clean["skills"], [])
        self.assertEqual(clean["rules"]["status"], "matched")

    def test_setup_review_checks_files_not_just_device_ledger(self):
        a, b = self.first, self.second
        for name in ("unpublished", "download", "different"):
            folder = a / ".claude/skills" / name
            folder.mkdir()
            (folder / "SKILL.md").write_text("From first computer")
        (a / ".claude/CLAUDE.md").write_text("- Local rules")
        self.check(self.connect(a, first=True))
        uploads = self.review(a, "enable_cross_device")
        self.assertTrue(uploads["rules"]["can_offer_upload"])
        self.assertEqual(len(uploads["skills"]), 3)
        self.assertTrue(all(row["can_offer_upload"] for row in uploads["skills"]))
        for name in ("download", "different"):
            self.check(helper.execute_action(home=a, repo=a / ".agent-sync/repo", action="push", kind="skill", item_id=name))
        self.check(helper.execute_action(home=a, repo=a / ".agent-sync/repo", action="push", kind="rule", item_id="global-rules"))
        (b / ".claude/skills/different").mkdir()
        existing = b / ".claude/skills/different/SKILL.md"
        existing.write_text("My own changes")
        (b / ".claude/CLAUDE.md").write_text("- My preferences")
        self.check(self.connect(b))
        def refs():
            return subprocess.check_output(["git", "show-ref"], cwd=self.bare)
        before = refs()
        joined = self.review(b, "join_second_device")
        states = {row["name"]: row["status"] for row in joined["skills"]}
        self.assertEqual(states, {"unpublished": "not_shared", "download": "available_to_pull", "different": "compare"})
        self.assertEqual(joined["rules"]["status"], "compare")
        self.assertEqual(existing.read_text(), "My own changes")
        self.assertFalse((b / ".claude/skills/download").exists())
        self.assertEqual(before, refs())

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

    def test_transient_network_errors_retry_and_report_truthfully(self):
        a = self.first
        skill = a / ".claude/skills/net-check/SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text("---\ndescription: network retry test\n---\nBody.\n")
        self.check(self.connect(a, first=True))

        # 1. Transient EOF on gh api repos/{slug} recovers automatically on retry.
        repo_calls = {"n": 0}
        real_stub = helper.run_cmd

        def flaky_repo_stub(args, cwd=None, **kwargs):
            if args[0] == "gh" and f"repos/{self.slug}" in args:
                repo_calls["n"] += 1
                if repo_calls["n"] <= 2:
                    return subprocess.CompletedProcess(
                        args, 1, "", f'Get "https://api.github.com/repos/{self.slug}": EOF\n'
                    )
            return real_stub(args, cwd=cwd, **kwargs)

        with patch.object(helper, "_NETWORK_RETRY_DELAYS", (0.0, 0.0)), \
                patch.object(helper, "run_cmd", side_effect=flaky_repo_stub):
            res = helper.execute_action(
                home=a, repo=a / ".agent-sync/repo", action="push", kind="skill", item_id="net-check"
            )
            self.check(res)
            # 2 failed EOF attempts + 1 succeeded attempt, and no redundant second verify_private_repo in ledger publish
            self.assertEqual(repo_calls["n"], 3)

        # 2. Persistent EOF reports network error (HTTP 502), never misleading "repo not found / no access" (403).
        skill.write_text("---\ndescription: network retry test\n---\nUpdated.\n")
        eof_calls = {"n": 0}

        def always_eof_stub(args, cwd=None, **kwargs):
            if args[0] == "gh" and f"repos/{self.slug}" in args:
                eof_calls["n"] += 1
                return subprocess.CompletedProcess(
                    args, 1, "", f'Get "https://api.github.com/repos/{self.slug}": EOF\n'
                )
            return real_stub(args, cwd=cwd, **kwargs)

        with patch.object(helper, "_NETWORK_RETRY_DELAYS", (0.0, 0.0)), \
                patch.object(helper, "run_cmd", side_effect=always_eof_stub):
            failed = helper.execute_action(
                home=a, repo=a / ".agent-sync/repo", action="push", kind="skill", item_id="net-check"
            )
            self.assertFalse(failed["ok"])
            self.assertEqual(failed["status"], 502)
            self.assertIn("网络", failed["error"])
            self.assertNotIn("未找到同步仓库", failed["error"])
            self.assertEqual(eof_calls["n"], 3)

        # 3. Real HTTP 404 does not retry and keeps the missing-repo message.
        not_found_calls = {"n": 0}

        def not_found_stub(args, cwd=None, **kwargs):
            if args[0] == "gh" and f"repos/{self.slug}" in args:
                not_found_calls["n"] += 1
                return subprocess.CompletedProcess(args, 1, "", "gh: Not Found (HTTP 404)\n")
            return real_stub(args, cwd=cwd, **kwargs)

        with patch.object(helper, "_NETWORK_RETRY_DELAYS", (0.0, 0.0)), \
                patch.object(helper, "run_cmd", side_effect=not_found_stub):
            missing = helper.execute_action(
                home=a, repo=a / ".agent-sync/repo", action="push", kind="skill", item_id="net-check"
            )
            self.assertFalse(missing["ok"])
            self.assertEqual(missing["status"], 403)
            self.assertIn("未找到同步仓库", missing["error"])
            self.assertEqual(not_found_calls["n"], 1)

        # 4. Transient TLS timeout on github_login recovers and persistent timeout reports network error.
        user_calls = {"n": 0}

        def flaky_user_stub(args, cwd=None, **kwargs):
            if args[0] == "gh" and "user" in args:
                user_calls["n"] += 1
                if user_calls["n"] == 1:
                    return subprocess.CompletedProcess(
                        args, 1, "", 'Get "https://api.github.com/user": net/http: TLS handshake timeout\n'
                    )
            return real_stub(args, cwd=cwd, **kwargs)

        with patch.object(helper, "_NETWORK_RETRY_DELAYS", (0.0, 0.0)), \
                patch.object(helper, "run_cmd", side_effect=flaky_user_stub):
            self.assertEqual(helper.github_login(), self.login)
            self.assertEqual(user_calls["n"], 2)

        def always_timeout_user(args, cwd=None, **kwargs):
            if args[0] == "gh" and "user" in args:
                return subprocess.CompletedProcess(args, 124, "", "Command timed out after 30s")
            return real_stub(args, cwd=cwd, **kwargs)

        with patch.object(helper, "_NETWORK_RETRY_DELAYS", (0.0, 0.0)), \
                patch.object(helper, "run_cmd", side_effect=always_timeout_user):
            with self.assertRaises(helper.TransientNetworkError):
                helper.github_login()

        # 5. Transient SSL_ERROR_SYSCALL on git push recovers without misreporting permission error.
        push_calls = {"n": 0}

        def flaky_push_stub(args, cwd=None, **kwargs):
            if args[0] == "git" and "push" in args:
                push_calls["n"] += 1
                if push_calls["n"] == 1:
                    return subprocess.CompletedProcess(
                        args,
                        128,
                        "",
                        "fatal: unable to access 'https://github.com/alice/agent-sync-data.git/': LibreSSL SSL_ERROR_SYSCALL in connection to github.com:443\n",
                    )
            return real_stub(args, cwd=cwd, **kwargs)

        with patch.object(helper, "_NETWORK_RETRY_DELAYS", (0.0, 0.0)), \
                patch.object(helper, "run_cmd", side_effect=flaky_push_stub):
            self.check(helper.publish_snapshot_to_ledger(home=a, force=True))
            self.assertEqual(push_calls["n"], 2)

    def test_run_cmd_sets_git_http_resilience_defaults(self):
        ver = self._real_run_cmd(["git", "config", "--get", "http.version"])
        buf = self._real_run_cmd(["git", "config", "--get", "http.postBuffer"])
        self.assertEqual(ver.returncode, 0)
        self.assertEqual(ver.stdout.strip(), "HTTP/1.1")
        self.assertEqual(buf.returncode, 0)
        self.assertEqual(buf.stdout.strip(), "157286400")

    def test_installer_download_prefers_direct_and_falls_back_to_proxy_and_curl(self):
        class FakeResp:
            def __init__(self, body: bytes):
                self.status = 200
                self._body = body

            def read(self) -> bytes:
                return self._body

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        # 1. Direct opener succeeds immediately without touching default proxy urlopen or curl.
        direct_opener = type("Opener", (), {"open": lambda self, req, timeout=None: FakeResp(b"direct-ok")})()
        with patch.object(installer, "_DOWNLOAD_RETRY_DELAY", 0.0), \
                patch.object(installer, "build_opener", return_value=direct_opener), \
                patch.object(installer, "urlopen", side_effect=AssertionError("should not use proxy")) as uopen, \
                patch.object(installer, "_download_via_curl", side_effect=AssertionError("should not use curl")) as curl_fn:
            self.assertEqual(installer._download_bytes("https://agentsync.vip/app.js"), b"direct-ok")
            uopen.assert_not_called()
            curl_fn.assert_not_called()

        # 2. Direct times out twice -> falls back to default proxy opener.
        direct_attempts = {"n": 0}

        def failing_direct(req, timeout=None):
            direct_attempts["n"] += 1
            raise TimeoutError("The read operation timed out")

        slow_opener = type("Opener", (), {"open": staticmethod(failing_direct)})()
        with patch.object(installer, "_DOWNLOAD_RETRY_DELAY", 0.0), \
                patch.object(installer, "build_opener", return_value=slow_opener), \
                patch.object(installer, "urlopen", return_value=FakeResp(b"proxy-ok")) as uopen, \
                patch.object(installer, "_download_via_curl", side_effect=AssertionError("should not use curl")):
            self.assertEqual(installer._download_bytes("https://agentsync.vip/app.js"), b"proxy-ok")
            self.assertEqual(direct_attempts["n"], 2)
            uopen.assert_called_once()

        # 3. Direct fails and urllib rejects socks5 proxy -> falls back to system curl.
        with patch.object(installer, "_DOWNLOAD_RETRY_DELAY", 0.0), \
                patch.object(installer, "build_opener", return_value=slow_opener), \
                patch.object(installer, "urlopen", side_effect=installer.URLError("unknown url type: socks5")), \
                patch.object(installer, "_download_via_curl", return_value=b"curl-ok") as curl_fn:
            self.assertEqual(installer._download_bytes("https://agentsync.vip/app.js"), b"curl-ok")
            curl_fn.assert_called_once()

    def test_preflight_catches_replace_permission_error_and_cleans_probes(self):
        la_dir = self.first / "Library/LaunchAgents"
        la_dir.mkdir(parents=True, exist_ok=True)
        with patch.object(installer.sys, "platform", "darwin"), \
                patch.object(installer.os, "replace", side_effect=PermissionError("Operation not permitted")), \
                patch.object(installer, "_stop_existing_daemons") as stop, \
                patch.object(installer, "_install_files") as files:
            with self.assertRaisesRegex(RuntimeError, r"终端.*NO_PROXY"):
                installer.install_helper(home=self.first)
            stop.assert_not_called()
            files.assert_not_called()
        self.assertEqual(list(la_dir.glob(".agent-sync-check-*")), [])

    def test_git_history_deletion_prompts_peer_to_delete_unless_local_is_newer(self):
        a, b = self.first, self.second
        _, peer = self._prepare_pair()
        repo_a = a / ".agent-sync/repo"
        # Simulate deleting the skill directly via git commit/PR without an Agent Sync tombstone marker.
        self.assertEqual(self._real_run_cmd(["git", "fetch", "origin", "main"], cwd=repo_a).returncode, 0)
        self.assertEqual(self._real_run_cmd(["git", "reset", "--hard", "origin/main"], cwd=repo_a).returncode, 0)
        self.assertEqual(self._real_run_cmd(["git", "rm", "-rf", "skills/report-kit"], cwd=repo_a).returncode, 0)
        self.assertEqual(
            self._real_run_cmd(
                [
                    "git",
                    "-c",
                    "user.name=Alice",
                    "-c",
                    "user.email=alice@example.com",
                    "commit",
                    "-m",
                    "Retire report-kit directly in git",
                ],
                cwd=repo_a,
            ).returncode,
            0,
        )
        self.assertEqual(self._real_run_cmd(["git", "push", "origin", "main"], cwd=repo_a).returncode, 0)

        # Peer B still has the older copy -> must see pending_delete and be blocked from re-uploading.
        board_b = helper.build_board_state(home=b, fetch_remote=True)
        entry_b = next(u for u in board_b["cross_device_diff"]["unified_skills"] if u["name"] == "report-kit")
        self.assertTrue(entry_b["pending_delete"])
        self.assertTrue(entry_b["deleted_at"])
        self.assertTrue(any(d["name"] == "report-kit" and d["pending"] and d["recoverable"] for d in board_b["deleted_skills"]))
        self.assertTrue(helper.HelperRuntime(b, 0).preview(action="push", kind="skill", item_id="report-kit")["read_only_plan"])

        # Peer B accepts deletion -> local file is backed up and removed, and git-history record no longer clutters deleted_skills.
        self.check(self._confirm(b, "accept_delete"))
        self.assertFalse(peer.exists())
        after_b = helper.build_board_state(home=b, fetch_remote=True)
        self.assertFalse(any(d["name"] == "report-kit" for d in after_b["deleted_skills"]))

        # If Peer B later creates a strictly newer local version of report-kit, it is treated as a new local skill, not pending_delete.
        peer.parent.mkdir(parents=True, exist_ok=True)
        peer.write_text("---\ndescription: brand new report\n---\nRebuilt after deletion\n", encoding="utf-8")
        future_ts = time.time() + 3600
        os.utime(peer, (future_ts, future_ts))
        rebuilt_b = helper.build_board_state(home=b, fetch_remote=False)
        rebuilt_entry = next(u for u in rebuilt_b["cross_device_diff"]["unified_skills"] if u["name"] == "report-kit")
        self.assertFalse(rebuilt_entry["pending_delete"])
        plan_push = helper.HelperRuntime(b, 0).preview(action="push", kind="skill", item_id="report-kit")
        self.assertFalse(plan_push["read_only_plan"])

    def test_rename_device_bypasses_cooldown_and_syncs_new_name_to_peer(self):
        a, b = self.first, self.second
        self.check(self.connect(a, first=True))
        self.check(self.connect(b))
        rt_a = helper.HelperRuntime(a, 0)
        # Prime cooldown with a normal ledger sync
        self.check(rt_a.sync_ledger(force=True))
        renamed = rt_a.rename_device("Personal Mac", False)
        self.assertTrue(renamed["ok"])
        self.assertEqual(rt_a.last_mono, 0.0)
        # Immediate non-forced sync right after rename must not be coalesced and must push the new name.
        synced = rt_a.sync_ledger(force=False)
        self.assertTrue(synced["ok"])
        self.assertFalse(synced.get("coalesced", False))
        self.assertTrue(synced.get("pushed"))
        board_b = helper.build_board_state(home=b, fetch_remote=True)
        peer_names = [d["device"]["display_name"] for d in board_b["devices"]]
        self.assertIn("Personal Mac", peer_names)

    def test_join_github_switch_repo_requires_flag_and_preserves_display_name(self):
        a, b = self.first, self.second
        # Device A initializes the primary repo (alice/agent-sync-data)
        self.check(self.connect(a, first=True))
        # Device B accidentally initialized a separate repo first and renamed itself to "Personal Mac"
        other_bare = self.root / "other-bare.git"
        other_slug = "alice/other-sync-repo"
        self.assertEqual(self._real_run_cmd(["git", "init", "--bare", str(other_bare)]).returncode, 0)

        real_run = helper.run_cmd

        def dual_repo_stub(args, cwd=None, **kwargs):
            if args[:2] == ["gh", "api"] and f"repos/{other_slug}" in args:
                return subprocess.CompletedProcess(
                    args,
                    0,
                    json.dumps({"private": True, "full_name": other_slug, "permissions": {"push": True}}),
                    "",
                )
            if f"https://github.com/{other_slug}.git" in args:
                patched = [str(other_bare) if a == f"https://github.com/{other_slug}.git" else a for a in args]
                return self._real_run_cmd(patched, cwd=cwd, **kwargs)
            if args[:3] == ["git", "remote", "get-url"]:
                raw = self._real_run_cmd(args, cwd=cwd, **kwargs)
                if raw.stdout.strip() == str(other_bare):
                    return subprocess.CompletedProcess(args, 0, f"https://github.com/{other_slug}.git\n", "")
            return real_run(args, cwd=cwd, **kwargs)

        with patch.object(helper, "run_cmd", side_effect=dual_repo_stub):
            self.check(helper.bind_github_repo(b, other_slug))
            self.assertTrue(helper.HelperRuntime(b, 0).rename_device("Personal Mac", False)["ok"])
            # Without --switch-repo, joining Device A's repo must be refused and point to --switch-repo.
            refused = helper.bind_github_repo(b, self.slug, join=True)
            self.assertFalse(refused["ok"])
            self.assertIn("--switch-repo", refused["error"])
            self.assertEqual(helper.load_config(b)["github_repo"], other_slug)
            # With --switch-repo, Device B archives the old managed checkout, joins Device A's repo, and preserves "Personal Mac".
            switched = self.check(helper.bind_github_repo(b, self.slug, join=True, switch_repo=True))
            self.assertEqual(switched["github_repo"], self.slug)
            self.assertEqual(switched["switched_from"], other_slug)
            self.assertEqual(switched["device"], "Personal Mac")
            self.assertTrue(switched["connected_peers"])
            self.assertTrue(list((b / ".agent-sync/backups").glob("*-repo-switch")))
            board_a = helper.build_board_state(home=a, fetch_remote=True)
            self.assertIn("Personal Mac", [d["device"]["display_name"] for d in board_a["devices"]])

    def test_upgrade_skips_rewriting_matching_protected_plist_and_kickstarts(self):
        port = 14392
        la_dir = self.first / "Library/LaunchAgents"
        la_dir.mkdir(parents=True, exist_ok=True)
        plist_path = la_dir / f"{installer.LABEL}.plist"
        plist_data = installer._build_plist_data(self.first, port)
        with plist_path.open("wb") as fh:
            plistlib.dump(plist_data, fh)
        original_bytes = plist_path.read_bytes()

        calls = []
        real_replace = os.replace

        def fake_replace(src, dst):
            if Path(dst).parent == la_dir:
                raise PermissionError("Operation not permitted")
            return real_replace(src, dst)

        def fake_run(args, **kwargs):
            calls.append(list(args))
            return subprocess.CompletedProcess(args, 0, "", "")

        with patch.object(installer.sys, "platform", "darwin"), \
                patch.object(installer.os, "replace", side_effect=fake_replace), \
                patch.object(installer.subprocess, "run", side_effect=fake_run), \
                patch.object(installer, "_verify_running", return_value={"ok": True, "helper_version": helper.HELPER_VERSION}) as verify:
            res = installer.install_helper(home=self.first, port=port)

        self.assertTrue(res["ok"])
        self.assertTrue(res["upgraded"])
        self.assertTrue(res["health_ok"])
        self.assertEqual(plist_path.read_bytes(), original_bytes)
        verify.assert_called_once()
        kick_calls = [c for c in calls if c[:3] == ["launchctl", "kickstart", "-k"]]
        self.assertEqual(len(kick_calls), 1)
        self.assertTrue(kick_calls[0][3].endswith(f"/{installer.LABEL}"))
        self.assertFalse(any(c[:2] == ["launchctl", "bootstrap"] for c in calls))

    def test_upgrade_still_fails_cleanly_when_protected_plist_differs(self):
        existing = self.first / ".agent-sync/bin/agent_sync_helper.py"
        existing.parent.mkdir(parents=True, exist_ok=True)
        existing.write_text("previous")
        la_dir = self.first / "Library/LaunchAgents"
        la_dir.mkdir(parents=True, exist_ok=True)
        plist_path = la_dir / f"{installer.LABEL}.plist"
        # Existing plist targets a different port, so it must be rewritten rather than reused.
        with plist_path.open("wb") as fh:
            plistlib.dump(installer._build_plist_data(self.first, 14399), fh)

        with patch.object(installer.sys, "platform", "darwin"), \
                patch.object(installer.os, "replace", side_effect=PermissionError("Operation not permitted")), \
                patch.object(installer, "_stop_existing_daemons") as stop, \
                patch.object(installer, "_install_files") as files:
            with self.assertRaisesRegex(RuntimeError, r"终端.*NO_PROXY"):
                installer.install_helper(home=self.first, port=14392)
            stop.assert_not_called()
            files.assert_not_called()
        self.assertEqual(existing.read_text(), "previous")

    def test_connect_github_on_second_mac_reuses_default_repo_without_overwriting_peer(self):
        a, b = self.first, self.second
        first = self.check(self.connect(a, first=True))
        # Simulate a second Mac whose local config starts with the exact same device_id before connecting.
        cfg_b = helper.load_config(b)
        cfg_b["device_id"] = first["ledger"]["device_id"]
        helper.save_config(b, cfg_b)

        second = self.check(self.connect(b, first=True))
        self.assertTrue(second.get("reused_existing_repo"))
        self.assertEqual(second["github_repo"], self.slug)
        self.assertEqual(second["connected_peers"], [first["device"]])
        self.assertNotEqual(second["ledger"]["device_id"], first["ledger"]["device_id"])

        board_a = helper.build_board_state(home=a, fetch_remote=True)
        board_b = helper.build_board_state(home=b, fetch_remote=True)
        self.assertEqual(len(board_a["devices"]), 2)
        self.assertEqual(len(board_b["devices"]), 2)

    def test_connect_github_stops_when_custom_or_multiple_sync_repos_exist(self):
        b = self.second
        self.discovered_repos = [{
            "nameWithOwner": "alice/custom-skills-sync",
            "isArchived": False,
            "ref": {
                "name": "sync-ledger",
                "target": {
                    "committedDate": "2026-12-15T12:00:00Z",
                    "tree": {"entries": [{"name": "README.md"}, {"name": "devices"}]},
                },
            },
            "devicesTree": {"entries": [{"name": "work-mac.json"}]},
        }]
        res_custom = self.connect(b, first=True)
        self.assertFalse(res_custom["ok"])
        self.assertTrue(res_custom.get("needs_repo_choice"))
        self.assertEqual([r["repo"] for r in res_custom["existing_sync_repos"]], ["alice/custom-skills-sync"])
        self.assertIn("--join-github alice/custom-skills-sync", res_custom["recommended_command"])
        self.assertFalse(self.bare.exists())

        self.discovered_repos.append({
            "nameWithOwner": self.slug,
            "isArchived": False,
            "ref": {
                "name": "sync-ledger",
                "target": {
                    "committedDate": "2026-12-15T11:00:00Z",
                    "tree": {"entries": [{"name": "README.md"}, {"name": "devices"}]},
                },
            },
            "devicesTree": {"entries": [{"name": "personal-mac.json"}]},
        })
        res_multi = self.connect(b, first=True)
        self.assertFalse(res_multi["ok"])
        self.assertTrue(res_multi.get("needs_repo_choice"))
        self.assertEqual(len(res_multi["existing_sync_repos"]), 2)
        self.assertIn("--join-github <owner/repo>", res_multi["recommended_command"])
        self.assertFalse(self.bare.exists())

    def test_switch_repo_materializes_client_symlinks_pointing_to_old_repo(self):
        a, b = self.first, self.second
        # Device A pushes `shared-kit` to the primary repo.
        skill_a = a / ".claude/skills/shared-kit/SKILL.md"
        skill_a.parent.mkdir(parents=True)
        skill_a.write_text("---\ndescription: from A\n---\nVersion A\n", encoding="utf-8")
        self.check(self.connect(a, first=True))
        self.check(helper.execute_action(home=a, repo=a / ".agent-sync/repo", action="push", kind="skill", item_id="shared-kit"))

        # Device B binds to a separate repo and links two local skills into its old managed repo.
        other_bare = self.root / "other-switch.git"
        other_slug = "alice/other-sync-repo"
        self.assertEqual(self._real_run_cmd(["git", "init", "--bare", "-b", "main", str(other_bare)]).returncode, 0)
        real_run = helper.run_cmd

        def dual_repo_stub(args, cwd=None, **kwargs):
            if args[:2] == ["gh", "api"] and f"repos/{other_slug}" in args:
                return subprocess.CompletedProcess(
                    args, 0, json.dumps({"private": True, "full_name": other_slug, "permissions": {"push": True}}), ""
                )
            if f"https://github.com/{other_slug}.git" in args:
                patched = [str(other_bare) if a == f"https://github.com/{other_slug}.git" else a for a in args]
                return self._real_run_cmd(patched, cwd=cwd, **kwargs)
            if args[:3] == ["git", "remote", "get-url"]:
                raw = self._real_run_cmd(args, cwd=cwd, **kwargs)
                if raw.stdout.strip() == str(other_bare):
                    return subprocess.CompletedProcess(args, 0, f"https://github.com/{other_slug}.git\n", "")
            return real_run(args, cwd=cwd, **kwargs)

        with patch.object(helper, "run_cmd", side_effect=dual_repo_stub):
            self.check(helper.bind_github_repo(b, other_slug))
            for name, body in (("shared-kit", "Version B"), ("only-old", "Only in old repo")):
                p = b / ".claude/skills" / name
                p.mkdir(parents=True, exist_ok=True)
                (p / "SKILL.md").write_text(f"---\ndescription: {name}\n---\n{body}\n", encoding="utf-8")
                self.check(helper.execute_action(home=b, repo=b / ".agent-sync/repo", action="push", kind="skill", item_id=name))
            # Confirm both skills are now symlinks pointing into ~/.agent-sync/repo/skills/*
            self.assertTrue((b / ".claude/skills/shared-kit").is_symlink())
            self.assertTrue((b / ".claude/skills/only-old").is_symlink())

            # Switch Device B to Device A's repo. Both skills must remain intact with Device B's content.
            switched = self.check(helper.bind_github_repo(b, self.slug, join=True, switch_repo=True))
            self.assertEqual(switched["github_repo"], self.slug)
            self.assertEqual(switched["switched_from"], other_slug)
            for name, expected in (("shared-kit", "Version B"), ("only-old", "Only in old repo")):
                local_dir = b / ".claude/skills" / name
                self.assertFalse(local_dir.is_symlink())
                self.assertTrue((local_dir / "SKILL.md").is_file())
                self.assertIn(expected, (local_dir / "SKILL.md").read_text(encoding="utf-8"))

    def test_rename_peer_device_persists_to_github_and_reconciles_on_target(self):
        a, b = self.first, self.second
        self.check(self.connect(a, first=True))
        second = self.check(self.connect(b))
        b_id = second["ledger"]["device_id"]
        rt_a = helper.HelperRuntime(a, 0)
        rt_b = helper.HelperRuntime(b, 0)
        self.assertIn("rename_peer_device", rt_a.health_payload()["capabilities"])

        # Rename Device B directly from Device A -> writes to GitHub sync-ledger immediately
        renamed = self.check(rt_a.rename_device("Office Mac", False, device_id=b_id))
        self.assertFalse(renamed["is_local"])
        self.assertTrue(renamed["synced"])
        self.assertEqual(renamed["device_id"], b_id)
        self.assertEqual(renamed["display_name"], "Office Mac")

        # Device A's local-first board immediately reflects the new peer name without extra fetch
        board_a_local = helper.build_board_state(home=a, fetch_remote=False)
        peer_a = next(d["device"] for d in board_a_local["devices"] if d["device"]["id"] == b_id)
        self.assertEqual(peer_a["display_name"], "Office Mac")

        # Verify GitHub sync-ledger contains both updated peer shard and device-names.json
        names_raw = helper.git_read_ref_blob(a / ".agent-sync/repo", "refs/remotes/origin/sync-ledger", helper.DEVICE_NAMES_FILE)
        self.assertIsNotNone(names_raw)
        names_doc = json.loads(names_raw.decode("utf-8"))
        self.assertEqual(names_doc["names"][b_id]["display_name"], "Office Mac")

        # Simulate a legacy helper on Device B overwriting only devices/<b_id>.json with its old name
        old_snap = json.loads(
            helper.git_read_ref_blob(b / ".agent-sync/repo", "refs/remotes/origin/sync-ledger", f"devices/{b_id}.json").decode("utf-8")
        )
        old_snap["device"]["display_name"] = second["device"]
        old_snap["device"]["short_label"] = second["device"]
        old_snap["device"].pop("display_name_updated_at", None)
        helper.write_device_record(b / ".agent-sync/repo", f"devices/{b_id}.json", json.dumps(old_snap, ensure_ascii=False, indent=2) + "\n")

        # Device A still sees "Office Mac" thanks to device-names.json override
        board_a_after_legacy = helper.build_board_state(home=a, fetch_remote=True)
        peer_a_after_legacy = next(d["device"] for d in board_a_after_legacy["devices"] if d["device"]["id"] == b_id)
        self.assertEqual(peer_a_after_legacy["display_name"], "Office Mac")

        # Upgraded Device B reconciles the remote rename into its own config and keeps it on sync
        board_b = helper.build_board_state(home=b, fetch_remote=True)
        self.assertEqual(board_b["local_device"]["device"]["display_name"], "Office Mac")
        cfg_b = helper.load_config(b)
        self.assertEqual(cfg_b["display_name"], "Office Mac")
        self.assertFalse(cfg_b["use_computer_name"])
        synced_b = self.check(rt_b.sync_ledger(force=True))
        self.assertEqual(synced_b["display_name"], "Office Mac")

        # Later, Device B renames itself locally -> overrides the earlier remote rename cleanly
        self.check(rt_b.rename_device("Studio Mac", False))
        self.check(rt_b.sync_ledger(force=True))
        board_a_final = helper.build_board_state(home=a, fetch_remote=True)
        peer_a_final = next(d["device"] for d in board_a_final["devices"] if d["device"]["id"] == b_id)
        self.assertEqual(peer_a_final["display_name"], "Studio Mac")

        # Validation & error cases
        self.assertFalse(rt_a.rename_device(None, True, device_id=b_id)["ok"])
        missing = rt_a.rename_device("Ghost Mac", False, device_id="nonexistent-device")
        self.assertFalse(missing["ok"])
        self.assertEqual(missing.get("status"), 404)

        # Local-only mode cannot rename a remote device
        local_only = self.root / "local-only"
        (local_only / ".claude/skills").mkdir(parents=True)
        rt_local = helper.HelperRuntime(local_only, 0)
        self.assertNotIn("rename_peer_device", rt_local.health_payload()["capabilities"])
        self.assertFalse(rt_local.rename_device("Other Mac", False, device_id="peer-1")["ok"])

    def test_pull_uses_batch_archive_skips_duplicate_fetch_and_reports_progress(self):
        a, b = self.first, self.second
        self.check(self.connect(a, first=True))
        self.check(self.connect(b))
        skill_dir = a / ".claude/skills/design-kit"
        (skill_dir / "assets").mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text("---\ndescription: visual kit\n---\nBody\n")
        (skill_dir / "assets/模板.html").write_text("<h1>Hello</h1>\n")
        script = skill_dir / "run.sh"
        script.write_text("#!/bin/sh\necho ok\n")
        script.chmod(0o755)
        self.check(helper.execute_action(home=a, repo=a / ".agent-sync/repo", action="push", kind="skill", item_id="design-kit"))

        rt_b = helper.HelperRuntime(b, 0)
        self.assertIsNone(rt_b.health_payload().get("active_action"))
        plan = rt_b.preview(action="pull", kind="skill", item_id="design-kit")
        self.assertIsNotNone(plan)
        self.assertFalse(plan["read_only_plan"])
        self.assertIsNone(rt_b.health_payload().get("active_action"))

        seen_stages = []
        fetch_calls = []
        orig_set = rt_b._set_active_action
        orig_net = helper._run_network_cmd

        def spy_set(**kwargs):
            seen_stages.append((kwargs["stage"], kwargs["percent"], kwargs["label"]))
            return orig_set(**kwargs)

        def spy_net(args, *a_args, **kw):
            if len(args) >= 4 and args[:4] == ["git", "fetch", "--no-tags", "origin"] and "main" in args:
                fetch_calls.append(list(args))
            return orig_net(args, *a_args, **kw)

        with patch.object(rt_b, "_set_active_action", side_effect=spy_set), patch.object(helper, "_run_network_cmd", side_effect=spy_net):
            res = self.check(rt_b.apply(action="pull", kind="skill", item_id="design-kit", expected_revision=plan["revision"]))

        self.assertEqual(fetch_calls, [], "pull immediately after preview must skip redundant origin/main fetch")
        stage_names = [s[0] for s in seen_stages]
        for expected_stage in ("backup", "downloading", "aligning", "syncing_ledger", "done"):
            self.assertIn(expected_stage, stage_names)
        self.assertIsNone(rt_b.health_payload().get("active_action"))
        dest = b / ".claude/skills/design-kit"
        self.assertEqual((dest / "assets/模板.html").read_text(), "<h1>Hello</h1>\n")
        self.assertTrue(os.access(dest / "run.sh", os.X_OK))
        self.assertTrue(res["ledger"]["ok"])

    def test_skill_detail_exposes_sanitized_locations_and_large_rule_merge_body(self):
        home = self.root / "detail-and-body"
        store_skill = home / ".agent-sync/store/skills/demo-kit"
        store_skill.mkdir(parents=True)
        (store_skill / "SKILL.md").write_text("---\ndescription: demo\n---\nHello\n", encoding="utf-8")
        (home / ".codex/skills").mkdir(parents=True)
        (home / ".codex/skills/demo-kit").symlink_to(store_skill)
        wb_copy = home / ".workbuddy/skills/demo-kit"
        wb_copy.mkdir(parents=True)
        (wb_copy / "SKILL.md").write_text("---\ndescription: demo\n---\nHello\n", encoding="utf-8")

        detail = helper.get_item_detail("skill", "demo-kit", home=home)
        self.assertIsNotNone(detail)
        locs = detail.get("locations") or []
        by_client = {item["client_id"]: item for item in locs}
        self.assertIn("codex", by_client)
        self.assertTrue(by_client["codex"]["is_symlink"])
        self.assertEqual(by_client["codex"]["path"], "~/.codex/skills/demo-kit")
        self.assertEqual(by_client["codex"]["target"], "~/.agent-sync/store/skills/demo-kit")
        self.assertIn("workbuddy", by_client)
        self.assertFalse(by_client["workbuddy"]["is_symlink"])
        for loc in locs:
            self.assertNotIn(str(home), loc["path"])

        # Verify HTTP POST accepts >16 KB merge_rules payload and rejects >256 KB cleanly
        (home / ".codex/AGENTS.md").write_text("- old rule\n", encoding="utf-8")
        server, runtime = helper.create_helper_server(home=home, port=0)
        port = server.server_address[1]
        token = runtime.health_payload(include_token=True)["token"]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            large_rules = "- 规则条目\n" * 2400  # ~26 KB > old 16 KB cap
            req_ok = urllib.request.Request(
                f"http://127.0.0.1:{port}/apply-action",
                data=json.dumps({
                    "action": "merge_rules",
                    "kind": "rule",
                    "id": "global-rules",
                    "merged_content": large_rules,
                    "confirmed": True,
                }).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "X-Agent-Sync-Token": token,
                    "X-Agent-Sync-Confirm": "1",
                },
                method="POST",
            )
            with urllib.request.urlopen(req_ok, timeout=5) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertTrue(body["ok"])

            too_big = json.dumps({"merged_content": "x" * 270000}).encode("utf-8")
            req_big = urllib.request.Request(
                f"http://127.0.0.1:{port}/apply-action",
                data=too_big,
                headers={
                    "Content-Type": "application/json",
                    "X-Agent-Sync-Token": token,
                    "X-Agent-Sync-Confirm": "1",
                },
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req_big, timeout=5)
            self.assertEqual(ctx.exception.code, 400)
        finally:
            server.shutdown()
            server.server_close()

        # Verify non-macOS installer error message accurately mentions --skip-launchctl
        with patch.object(installer.sys, "platform", "win32"):
            with self.assertRaises(RuntimeError) as err:
                installer.install_helper(home=home, skip_launchctl=False)
            self.assertIn("--skip-launchctl", str(err.exception))
