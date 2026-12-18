#!/usr/bin/env python3
"""Windows Preview & cross-platform compatibility tests (runs on both macOS and real windows-latest CI)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "helper"))
import agent_sync_helper as helper  # noqa: E402
import install_helper as installer  # noqa: E402
import uninstall_helper as uninstaller  # noqa: E402


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class WindowsCompatibilityTests(unittest.TestCase):
    def test_scrub_home_path_handles_windows_paths_and_passes_secret_guard(self) -> None:
        fake_home = Path(r"C:\Users\alice")
        raw = r"C:\Users\alice\.workbuddy\skills\plain-writing\SKILL.md"
        scrubbed = helper.scrub_home_path(raw, fake_home)
        self.assertEqual(scrubbed, "~/.workbuddy/skills/plain-writing/SKILL.md")
        self.assertEqual(helper.run_secret_guard({"path": scrubbed}, fake_home), [])

    def test_windows_startup_vbs_generation_and_path(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td) / "winhome"
            home.mkdir()
            vbs_path = installer._windows_startup_vbs_path(home)
            self.assertTrue(str(vbs_path).replace("\\", "/").endswith("Startup/AgentSyncHelper.vbs"))
            content = installer._build_windows_startup_vbs(
                r"C:\Program Files\Python312\pythonw.exe",
                home / ".agent-sync/bin/agent_sync_helper.py",
                4392,
            )
            self.assertIn("WScript.Shell", content)
            self.assertIn("--serve --port 4392", content)
            self.assertIn(", 0, False", content)

    def test_shutdown_endpoint_requires_token_and_confirm_then_stops_server(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td) / "home"
            home.mkdir()
            server, _ = helper.create_helper_server(home=home, port=0)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            opener = build_opener(ProxyHandler({}))
            origin = f"http://127.0.0.1:{port}"
            try:
                with opener.open(f"{origin}/health") as r:
                    health = json.load(r)
                token = health["token"]
                self.assertIn(health["os_family"], ("macos", "windows", "linux"))

                # Missing confirm header must fail with 403
                bad_req = Request(
                    f"{origin}/shutdown",
                    data=b"{}",
                    headers={"Content-Type": "application/json", "X-Agent-Sync-Token": token},
                    method="POST",
                )
                with self.assertRaises(HTTPError) as he:
                    opener.open(bad_req)
                self.assertEqual(he.exception.code, 403)

                # Valid token + confirm shuts server down gracefully
                ok_req = Request(
                    f"{origin}/shutdown",
                    data=b"{}",
                    headers={
                        "Content-Type": "application/json",
                        "X-Agent-Sync-Token": token,
                        "X-Agent-Sync-Confirm": "1",
                    },
                    method="POST",
                )
                with opener.open(ok_req) as r:
                    out = json.load(r)
                self.assertTrue(out["ok"])
                self.assertTrue(out["stopping"])
                thread.join(timeout=5.0)
                self.assertFalse(thread.is_alive())
            finally:
                server.server_close()

    def test_windows_link_fallback_to_copy_when_symlink_and_junction_unavailable(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            src = base / "store" / "demo-skill"
            src.mkdir(parents=True)
            (src / "SKILL.md").write_text("---\nname: demo-skill\ndescription: 中文测试\n---\n# Demo\n", encoding="utf-8")
            dst = base / "client" / "demo-skill"
            dst.parent.mkdir(parents=True)

            fake_fail = mock.Mock(returncode=1, stdout="", stderr="denied")
            with mock.patch.object(helper.sys, "platform", "win32"), \
                 mock.patch.object(helper.os, "symlink", side_effect=PermissionError("WinError 1314")), \
                 mock.patch.object(helper.subprocess, "run", return_value=fake_fail):
                kind = helper.link_or_copy_skill_dir(src, dst)
            self.assertEqual(kind, "copy")
            self.assertTrue((dst / "SKILL.md").is_file())
            self.assertIn("中文测试", (dst / "SKILL.md").read_text(encoding="utf-8"))

    @unittest.skipUnless(sys.platform == "win32", "Runs real NTFS Junction and Windows daemon lifecycle on windows-latest")
    def test_real_windows_junction_and_installer_lifecycle(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            home = base / "win_user"
            (home / ".workbuddy/skills/cn-writer").mkdir(parents=True)
            (home / ".workbuddy/skills/cn-writer/SKILL.md").write_text(
                "---\nname: cn-writer\ndescription: 中文润色技能\n---\n\n# 中文润色\n保持简洁自然。\n",
                encoding="utf-8",
            )
            (home / ".codex/skills").mkdir(parents=True)
            (home / ".codex/AGENTS.md").write_text("# 全局规则\n\n- 结论先行\n", encoding="utf-8")

            # 1. Force symlink PrivilegeError to test non-admin NTFS Junction fallback on real Windows!
            store_src = home / ".agent-sync/store/skills/cn-writer"
            store_src.mkdir(parents=True)
            (store_src / "SKILL.md").write_text(
                "---\nname: cn-writer\ndescription: 中文润色技能\n---\n\n# 中文润色\n保持简洁自然。\n",
                encoding="utf-8",
            )
            j_target = home / ".codex/skills/cn-writer"
            with mock.patch.object(helper.os, "symlink", side_effect=PermissionError("WinError 1314")):
                mode = helper.link_or_copy_skill_dir(store_src, j_target)
            self.assertEqual(mode, "junction")
            self.assertTrue(helper.is_dir_link(j_target))
            self.assertTrue((j_target / "SKILL.md").is_file())

            # Removing the Junction must NOT delete source files in store!
            helper.remove_dir_or_link(j_target)
            self.assertFalse(os.path.lexists(j_target))
            self.assertTrue((store_src / "SKILL.md").is_file())

            # 2. Full real Windows install -> live /health & /board -> clean uninstall
            port = _free_port()
            res = installer.install_helper(port=port, home=home, base_url="https://agentsync.vip")
            try:
                self.assertTrue(res["ok"], res)
                self.assertTrue(res["health_ok"], res)
                self.assertTrue(res["platform_preview"])
                self.assertEqual(res["device"]["id"][:4], "win-")
                self.assertIn("WorkBuddy", res["detected_clients"])
                self.assertIn("Codex", res["detected_clients"])
                vbs = installer._windows_startup_vbs_path(home)
                self.assertTrue(vbs.is_file())

                opener = build_opener(ProxyHandler({}))
                with opener.open(f"http://127.0.0.1:{port}/health", timeout=3.0) as r:
                    health = json.load(r)
                self.assertEqual(health["os_family"], "windows")
                self.assertEqual(health["helper_version"], helper.HELPER_VERSION)

                with opener.open(f"http://127.0.0.1:{port}/board", timeout=5.0) as r:
                    board = json.load(r)
                names = {s["name"] for s in board["local_device"]["skills"]}
                self.assertIn("cn-writer", names)
            finally:
                ures = uninstaller.uninstall_helper(home=home, port=port)
                self.assertTrue(ures["ok"], ures)

            self.assertFalse(installer._windows_startup_vbs_path(home).exists())
            self.assertFalse((home / ".agent-sync/bin").exists())
            # User skills are strictly preserved after uninstall
            self.assertTrue((home / ".workbuddy/skills/cn-writer/SKILL.md").is_file())

    def test_build_user_prompts_supports_windows_and_sync_folder(self):
        mac = helper.build_user_prompts(
            board_origin="https://agentsync.vip",
            github_repo="alice/agent-sync-data",
            sync_folder_label="iCloud 云盘",
            sync_folder_path="~/Library/Mobile Documents/com~apple~CloudDocs/AgentSync",
            target_os="macOS",
        )
        self.assertIn("iCloud / 同步文件夹", mac["install_single"])
        self.assertIn("Windows 预览版", mac["install_single"])
        self.assertIn("--connect-folder", mac["enable_sync_folder"])
        self.assertIn("--connect-folder", mac["join_sync_folder"])
        self.assertIn("iCloud 云盘", mac["join_sync_folder"])
        self.assertIn("python3 ~/.agent-sync/bin/agent_sync_helper.py --review-setup", mac["join_sync_folder"])
        self.assertNotIn("那台 Mac", mac["enable_cross_device"])

        win = helper.build_user_prompts(
            board_origin="https://agentsync.vip",
            github_repo="alice/agent-sync-data",
            sync_folder_label="OneDrive",
            sync_folder_path="~/OneDrive/AgentSync",
            target_os="Windows",
        )
        self.assertIn("irm https://agentsync.vip/install/install.py | python -", win["install_single"])
        self.assertIn("curl.exe -fsSL", win["install_single"])
        self.assertIn("PowerShell", win["upgrade"])
        self.assertNotIn("这台 Mac", win["upgrade"])
        self.assertIn("python ~/.agent-sync/bin/agent_sync_helper.py --connect-folder", win["join_sync_folder"])
        self.assertIn("OneDrive", win["join_sync_folder"])
        self.assertIn("python ~/.agent-sync/bin/agent_sync_helper.py --join-github alice/agent-sync-data", win["join_second_device"])
        self.assertEqual(win["uninstall_command"], "python ~/.agent-sync/bin/uninstall_helper.py")


if __name__ == "__main__":
    unittest.main()
