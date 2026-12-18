#!/usr/bin/env python3
"""End-to-end tests for Sync Folder Mode (iCloud Drive / OneDrive / Nutstore / Custom Folder)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parent / "helper"))
import agent_sync_helper as helper  # noqa: E402


def _make_skill(root: Path, name: str, body: str = "---\nname: test\ndescription: demo skill\n---\n\n# Demo\n") -> Path:
    sdir = root / name
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "SKILL.md").write_text(body, encoding="utf-8")
    return sdir


class SyncFolderModeTests(unittest.TestCase):
    def test_validate_sync_folder_paths_and_bare_cloud_root(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td) / "home"
            home.mkdir()
            (home / ".workbuddy/skills").mkdir(parents=True)
            cfg = helper.load_config(home)

            # Reject home itself, ~/.agent-sync, and client dirs
            for bad in [str(home), "~", "~/.agent-sync", "~/.agent-sync/sub", "~/.workbuddy/skills"]:
                with self.assertRaises(ValueError, msg=f"should reject {bad}"):
                    helper.validate_sync_folder_path(home, bad, cfg)

            # Bare cloud root automatically appends /AgentSync
            nutstore = home / "Nutstore Files"
            nutstore.mkdir()
            resolved, label = helper.validate_sync_folder_path(home, str(nutstore), cfg)
            self.assertEqual(resolved, nutstore / "AgentSync")
            self.assertEqual(label, "坚果云")

            # Missing iCloud Drive root gives actionable error instead of creating dead dir
            with self.assertRaises(ValueError) as ctx:
                helper.validate_sync_folder_path(
                    home,
                    "~/Library/Mobile Documents/com~apple~CloudDocs/AgentSync",
                    cfg,
                )
            self.assertIn("iCloud 云盘", str(ctx.exception))

            # When iCloud Drive root exists, candidate detection & validation succeed
            icloud_root = home / "Library/Mobile Documents/com~apple~CloudDocs"
            icloud_root.mkdir(parents=True)
            target, icloud_label = helper.validate_sync_folder_path(home, str(icloud_root), cfg)
            self.assertEqual(target, icloud_root / "AgentSync")
            self.assertEqual(icloud_label, "iCloud 云盘")

            cands = helper.detect_sync_folder_candidates(home)
            labels = {c["id"]: c for c in cands}
            self.assertIn("nutstore", labels)
            self.assertTrue(labels["nutstore"]["available"])
            if sys.platform == "darwin":
                self.assertIn("icloud", labels)
                self.assertTrue(labels["icloud"]["available"])
                self.assertTrue(labels["icloud"]["recommended"])

    def test_two_machines_folder_sync_privacy_rules_and_peer_rename(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            shared_folder = base / "Nutstore Files" / "AgentSync"
            shared_folder.parent.mkdir(parents=True)

            # Machine A: WorkBuddy + Codex
            home_a = base / "mac_a"
            (home_a / ".workbuddy/skills").mkdir(parents=True)
            (home_a / ".codex/skills").mkdir(parents=True)
            _make_skill(
                home_a / ".workbuddy/skills",
                "plain-writing",
                "---\nname: plain-writing\ndescription: 中文说人话润色\n---\n\n# Plain Writing\nWrite clearly.\n",
            )
            _make_skill(
                home_a / ".workbuddy/skills",
                "corp-deploy",
                "---\nname: corp-deploy\ndescription: 公司内部发布助手\n---\n\n仅限公司内部使用，访问 https://deploy.corp.internal\n",
            )
            (home_a / ".codex/AGENTS.md").write_text("# 全局规则\n\n- 结论先行\n- 保持简洁\n", encoding="utf-8")
            (home_a / ".workbuddy/MEMORY.md").write_text("# 私人记忆\n\n喜欢浅色主题。\n", encoding="utf-8")

            # Machine B: WorkBuddy + Antigravity
            home_b = base / "mac_b"
            (home_b / ".workbuddy/skills").mkdir(parents=True)
            (home_b / ".agents/skills").mkdir(parents=True)
            (home_b / ".gemini/antigravity").mkdir(parents=True)
            (home_b / ".workbuddy/MEMORY.md").write_text("# 家里电脑记忆\n\n不要动我的私人记忆。\n", encoding="utf-8")

            # Bind Machine A to Sync Folder
            res_a = helper.bind_sync_folder(home_a, str(shared_folder))
            self.assertTrue(res_a["ok"], res_a)
            self.assertEqual(res_a["mode"], "folder")
            self.assertEqual(res_a["sync_folder_label"], "坚果云")

            # Local align on corp-deploy must keep it strictly out of shared_folder!
            align_corp = helper.execute_action(
                home=home_a,
                repo=None,
                action="align_local",
                kind="skill",
                item_id="corp-deploy",
            )
            self.assertTrue(align_corp["ok"], align_corp)
            self.assertFalse((shared_folder / "skills" / "corp-deploy").exists())

            # Pushing corp-deploy must be blocked by privacy protection!
            push_corp_plan = helper.preview_action_plan(
                home=home_a,
                repo=None,
                action="push",
                kind="skill",
                item_id="corp-deploy",
            )
            self.assertIsNotNone(push_corp_plan)
            self.assertTrue(push_corp_plan["read_only_plan"])
            self.assertFalse((shared_folder / "skills" / "corp-deploy").exists())

            # Push shared skill plain-writing and global rules from Machine A
            push_skill = helper.execute_action(
                home=home_a,
                repo=None,
                action="push",
                kind="skill",
                item_id="plain-writing",
            )
            self.assertTrue(push_skill["ok"], push_skill)
            self.assertTrue((shared_folder / "skills/plain-writing/SKILL.md").is_file())

            push_rule = helper.execute_action(
                home=home_a,
                repo=None,
                action="push",
                kind="rule",
                item_id="global-rules",
            )
            self.assertTrue(push_rule["ok"], push_rule)
            self.assertTrue((shared_folder / "rules/AGENTS.global.md").is_file())

            # Bind Machine B to the SAME shared folder
            res_b = helper.bind_sync_folder(home_b, str(shared_folder))
            self.assertTrue(res_b["ok"], res_b)
            self.assertEqual(len(res_b["connected_peers"]), 1)

            board_b = helper.build_board_state(home=home_b)
            self.assertEqual(board_b["sync_backend"], "folder")
            self.assertTrue(board_b["folder_enabled"])
            self.assertFalse(board_b["github_enabled"])
            self.assertEqual(len(board_b["devices"]), 2)
            skill_names_b = {s["name"] for s in board_b["cross_device_diff"]["unified_skills"]}
            self.assertIn("plain-writing", skill_names_b)
            self.assertNotIn("corp-deploy", skill_names_b)

            # Detail preview on Machine B before pulling
            det_b = helper.get_item_detail("skill", "plain-writing", home=home_b)
            self.assertIsNotNone(det_b)
            self.assertIn("坚果云", det_b["subtitle"])

            # Pull plain-writing and global-rules on Machine B
            pull_skill_b = helper.execute_action(
                home=home_b,
                repo=None,
                action="pull",
                kind="skill",
                item_id="plain-writing",
            )
            self.assertTrue(pull_skill_b["ok"], pull_skill_b)
            self.assertTrue((home_b / ".workbuddy/skills/plain-writing/SKILL.md").is_file())
            self.assertTrue((home_b / ".agents/skills/plain-writing/SKILL.md").is_file())

            pull_rule_b = helper.execute_action(
                home=home_b,
                repo=None,
                action="pull",
                kind="rule",
                item_id="global-rules",
            )
            self.assertTrue(pull_rule_b["ok"], pull_rule_b)
            mem_b = (home_b / ".workbuddy/MEMORY.md").read_text(encoding="utf-8")
            self.assertIn("不要动我的私人记忆", mem_b)
            self.assertIn("结论先行", mem_b)
            self.assertIn("结论先行", (home_b / ".gemini/GEMINI.md").read_text(encoding="utf-8"))

            # Machine B renames Machine A -> Machine A adopts the new name on next board scan
            cfg_a = helper.load_config(home_a)
            cfg_b = helper.load_config(home_b)
            rn = helper.folder_rename_peer_device(home_b, shared_folder, cfg_b, cfg_a["device_id"], "公司主力 Mac")
            self.assertTrue(rn["ok"], rn)
            board_a_after = helper.build_board_state(home=home_a)
            self.assertEqual(board_a_after["local_device"]["device"]["display_name"], "公司主力 Mac")

            # Machine A deletes plain-writing -> Machine B sees pending_delete and can restore!
            del_plan = helper.preview_action_plan(home=home_a, repo=None, action="delete", kind="skill", item_id="plain-writing")
            self.assertIsNotNone(del_plan)
            self.assertFalse(del_plan["read_only_plan"])
            del_res = helper.execute_action(
                home=home_a,
                repo=None,
                action="delete",
                kind="skill",
                item_id="plain-writing",
                expected_revision=del_plan["revision"],
            )
            self.assertTrue(del_res["ok"], del_res)
            self.assertFalse((shared_folder / "skills/plain-writing").exists())

            board_b_del = helper.build_board_state(home=home_b)
            pw_b = next(s for s in board_b_del["cross_device_diff"]["unified_skills"] if s["name"] == "plain-writing")
            self.assertTrue(pw_b["pending_delete"])
            self.assertTrue(board_b_del["deleted_skills"][0]["recoverable"])

            # Machine B accepts delete -> then restores cleanly from trash!
            acc_plan = helper.preview_action_plan(home=home_b, repo=None, action="accept_delete", kind="skill", item_id="plain-writing")
            self.assertFalse(acc_plan["read_only_plan"])
            acc_res = helper.execute_action(
                home=home_b,
                repo=None,
                action="accept_delete",
                kind="skill",
                item_id="plain-writing",
                expected_revision=acc_plan["revision"],
            )
            self.assertTrue(acc_res["ok"], acc_res)
            self.assertFalse(os.path.lexists(home_b / ".workbuddy/skills/plain-writing"))

            rst_plan = helper.preview_action_plan(home=home_b, repo=None, action="restore", kind="skill", item_id="plain-writing")
            self.assertFalse(rst_plan["read_only_plan"])
            rst_res = helper.execute_action(
                home=home_b,
                repo=None,
                action="restore",
                kind="skill",
                item_id="plain-writing",
                expected_revision=rst_plan["revision"],
            )
            self.assertTrue(rst_res["ok"], rst_res)
            self.assertTrue((shared_folder / "skills/plain-writing/SKILL.md").is_file())
            self.assertTrue((home_b / ".workbuddy/skills/plain-writing/SKILL.md").is_file())

    def test_folder_http_api_icloud_guard_and_disconnect(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            home = base / "home"
            (home / ".workbuddy/skills").mkdir(parents=True)
            _make_skill(home / ".workbuddy/skills", "demo-skill")
            sync_dir = base / "OneDrive" / "AgentSync"
            sync_dir.parent.mkdir(parents=True)

            server, runtime = helper.create_helper_server(home=home, port=0)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            opener = build_opener(ProxyHandler({}))
            origin = f"http://127.0.0.1:{port}"
            try:
                with opener.open(f"{origin}/health") as r:
                    health = json.load(r)
                self.assertEqual(health["mode"], "local")
                self.assertIn("sync_folder", health["capabilities"])
                token = health["token"]

                with opener.open(f"{origin}/sync-folders") as r:
                    sf = json.load(r)
                self.assertTrue(sf["ok"])
                self.assertEqual(sf["mode"], "local")

                # Unauthorized POST without confirm fails
                req_bad = Request(
                    f"{origin}/config/sync-folder",
                    data=json.dumps({"action": "connect", "path": str(sync_dir)}).encode("utf-8"),
                    headers={"Content-Type": "application/json", "X-Agent-Sync-Token": token},
                    method="POST",
                )
                with self.assertRaises(HTTPError) as he:
                    opener.open(req_bad)
                self.assertEqual(he.exception.code, 403)

                # Authorized POST connects Sync Folder
                req_ok = Request(
                    f"{origin}/config/sync-folder",
                    data=json.dumps({"action": "connect", "path": str(sync_dir)}).encode("utf-8"),
                    headers={
                        "Content-Type": "application/json",
                        "X-Agent-Sync-Token": token,
                        "X-Agent-Sync-Confirm": "1",
                    },
                    method="POST",
                )
                with opener.open(req_ok) as r:
                    conn = json.load(r)
                self.assertTrue(conn["ok"])
                self.assertEqual(conn["sync_folder_label"], "OneDrive")

                with opener.open(f"{origin}/health") as r:
                    h2 = json.load(r)
                self.assertEqual(h2["mode"], "folder")
                self.assertEqual(h2["sync_folder_label"], "OneDrive")
                self.assertIn("push", h2["capabilities"])

                # Simulated iCloud evicted placeholder file blocks incomplete pull cleanly
                evicted = sync_dir / "skills" / "evicted-skill"
                evicted.mkdir(parents=True)
                (evicted / ".SKILL.md.icloud").write_bytes(b"placeholder")
                plan_ev = helper.preview_action_plan(home=home, repo=None, action="pull", kind="skill", item_id="evicted-skill")
                self.assertIsNotNone(plan_ev)
                self.assertTrue(plan_ev["read_only_plan"])
                self.assertIn("占位", plan_ev["summary"])

                # Disconnect safely returns to local mode without touching local skills
                req_disc = Request(
                    f"{origin}/config/sync-folder",
                    data=json.dumps({"action": "disconnect"}).encode("utf-8"),
                    headers={
                        "Content-Type": "application/json",
                        "X-Agent-Sync-Token": token,
                        "X-Agent-Sync-Confirm": "1",
                    },
                    method="POST",
                )
                with opener.open(req_disc) as r:
                    disc = json.load(r)
                self.assertTrue(disc["ok"])
                self.assertEqual(disc["mode"], "local")
                self.assertTrue((home / ".workbuddy/skills/demo-skill/SKILL.md").is_file())
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
