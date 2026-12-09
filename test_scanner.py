#!/usr/bin/env python3
"""Automated tests for Agent Sync Board scanner, sanitizer, multi-device diff, and read-only HTTP server."""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import scanner
from server import create_server


class TestAgentSyncBoard(unittest.TestCase):
    def test_real_local_scan_catches_actual_drifts_and_passes_privacy_guard(self) -> None:
        state = scanner.collect_board_state(check_remote=False, include_demo=False)
        self.assertTrue(state["read_only"])
        self.assertFalse(state["demo_mode"])
        self.assertGreaterEqual(len(state["devices"]), 1)

        local = state["local_device"]
        # Real repo has core shared skills
        skill_names = {s["name"] for s in local["skills"]}
        self.assertTrue(
            {"frontend-design", "mckinsey-design", "plain-speak", "ship", "video-ingest"}.issubset(
                skill_names
            )
        )

        # Privacy guard must pass with zero findings and never expose raw home path or prompt
        snap_bundle = state["shareable_snapshot"]
        self.assertTrue(snap_bundle["secret_guard_passed"], snap_bundle["secret_guard_findings"])
        serialized = json.dumps(snap_bundle["snapshot"], ensure_ascii=False)
        self.assertNotIn(str(Path.home()), serialized)
        self.assertNotIn('"prompt":', serialized)
        self.assertNotIn('"target_thread_id":', serialized)

        # Global rule digest and multi-agent automations (Codex + Antigravity) must be present
        digest_topics = [g["topic"] for g in local["rules"]["digest"]]
        self.assertIn("发布与收尾指令", digest_topics)
        agents_seen = {a["agent"] for a in local["automations"] if a["status"] == "ACTIVE"}
        self.assertIn("codex", agents_seen)
        self.assertIn("antigravity", agents_seen)

    def test_secret_guard_blocks_leaked_tokens_and_paths(self) -> None:
        fake_home = Path("/Users/alice")
        leaky = {
            "device": {"id": "mac"},
            "automations": [
                {"name": "bad ghp_1234567890abcdefghijklmnop", "targets": ["/Users/alice/secret"]},
            ],
            "prompt": "do not upload me",
        }
        findings = scanner.run_secret_guard(leaky, fake_home)
        rules = {f["rule"] for f in findings}
        self.assertIn("github_pat", rules)
        self.assertIn("raw_home_path", rules)
        self.assertIn("forbidden_field", rules)

    def test_isolated_sandbox_detects_rule_drift_and_preserves_memory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            repo = home / ".local/share/codex-workbuddy-skills"
            (repo / "skills/sample-skill").mkdir(parents=True)
            (repo / "skills/sample-skill/SKILL.md").write_text("# sample\n", encoding="utf-8")
            subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)

            # Set up Codex source rules + drifted WorkBuddy memory + synced Antigravity
            (home / ".codex/skills").mkdir(parents=True)
            (home / ".codex/skills/sample-skill").symlink_to(repo / "skills/sample-skill")
            (home / ".codex/AGENTS.md").write_text("# 协作偏好\n\n- 规则 A\n- 规则 B\n", encoding="utf-8")

            (home / ".gemini/config").mkdir(parents=True)
            (home / ".gemini/config/skills.json").write_text(
                json.dumps({"entries": [{"path": str(repo / "skills")}]}), encoding="utf-8"
            )
            (home / ".gemini/GEMINI.md").write_text(
                "# 协作偏好\n\n- 规则 A\n- 规则 B\n\n# 说人话\n\n保留正文\n", encoding="utf-8"
            )

            (home / ".workbuddy/skills").mkdir(parents=True)
            (home / ".workbuddy/MEMORY.md").write_text(
                "# 本地记忆\n\n- 我喜欢喝美式\n\n"
                f"{scanner.MARKER_START}\n## 全局协作偏好（同步自 ~/.codex/AGENTS.md）\n\n- 旧规则\n{scanner.MARKER_END}\n",
                encoding="utf-8",
            )
            # Add a retired skill stub to verify detection
            (home / ".workbuddy/skills/challenge-plan").mkdir()

            # Modify a tracked file without staging (" M SKILL.md") + add an untracked file
            (repo / "skills/sample-skill/SKILL.md").write_text("# sample modified\n", encoding="utf-8")
            (repo / "untracked_helper.py").write_text("print('hi')\n", encoding="utf-8")

            state = scanner.collect_board_state(home=home, repo_dir=repo, check_remote=False)
            local = state["local_device"]
            self.assertEqual([f["path"] for f in local["repo"]["modified_files"]], ["skills/sample-skill/SKILL.md"])
            self.assertEqual([f["path"] for f in local["repo"]["untracked_files"]], ["untracked_helper.py"])
            self.assertIn("untracked-untracked_helper.py", {d["id"] for d in local["drifts"]})
            self.assertEqual(local["repo"]["staged_files"], [])
            targets = {t["client_id"]: t for t in local["rules"]["targets"]}
            self.assertTrue(targets["antigravity"]["synced"])
            self.assertEqual(targets["antigravity"]["preserved_local_lines"], 3)
            self.assertFalse(targets["workbuddy"]["synced"])
            self.assertTrue(len(targets["workbuddy"]["diff_preview"]) > 0)
            self.assertEqual(targets["workbuddy"]["preserved_local_lines"], 3)
            self.assertEqual(len(local["retired_skills_present"]), 1)

    def test_cross_device_diff_classifies_tasks(self) -> None:
        local = scanner.collect_board_state(check_remote=False, include_demo=False)["local_device"]
        demo_company = scanner.build_demo_company_device(local)
        diff = scanner.compute_cross_device_diff([local, demo_company])
        self.assertEqual(diff["compared_count"], 2)
        self.assertFalse(diff["rules_consistent"])
        kinds = {item["diff_kind"] for item in diff["automation_diffs"]}
        self.assertIn("remote_only", kinds)
        self.assertIn("config_mismatch", kinds)
        self.assertIn("local_only", kinds)

    def test_remote_terminal_exclusive_skill_joins_unified_table(self) -> None:
        local = scanner.collect_board_state(check_remote=False, include_demo=False)["local_device"]
        work_mac = scanner.normalize_remote_snapshot(
            {
                "schema_version": "1.0",
                "device": {"id": "work-mac", "display_name": "Work Mac"},
                "timestamps": {"last_local_rules_align_at": "2026-12-08T10:00:00+08:00"},
                "rules": {"source_sha256_short": "deadbeef1234", "source_mtime": "2026-12-08T10:00:00+08:00"},
                "skills": [
                    {
                        "name": "mckinsey-chart",
                        "description": "麦肯锡风格图表与表格制作规范",
                        "content_sha_short": "a1b2c3d4e5",
                        "mtime": "2026-12-08T14:20:00+08:00",
                        "github_synced": False,
                    }
                ],
                "automations": [],
            }
        )
        diff = scanner.compute_cross_device_diff([local, work_mac])
        by_name = {s["name"]: s for s in diff["unified_skills"]}
        self.assertIn("mckinsey-chart", by_name)
        self.assertIsNone(by_name["mckinsey-chart"]["local"])
        self.assertEqual(by_name["mckinsey-chart"]["by_device"]["work-mac"]["content_sha_short"], "a1b2c3d4e5")
        self.assertEqual(by_name["mckinsey-chart"]["description"], "麦肯锡风格图表与表格制作规范")
        self.assertEqual(by_name["mckinsey-chart"]["category"], "visual")
        self.assertEqual(by_name["mckinsey-chart"]["category_label"], "视觉与图表")

    def test_detail_api_returns_skill_and_global_rule_with_ship(self) -> None:
        httpd = create_server("127.0.0.1", 0)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            with urlopen(f"http://127.0.0.1:{port}/api/detail?kind=skill&id=plain-speak", timeout=3) as resp:
                self.assertEqual(resp.status, 200)
                body = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(body["ok"])
                self.assertIn("说人话", body["detail"]["markdown"])

            with urlopen(f"http://127.0.0.1:{port}/api/detail?kind=rule&id=global-rules", timeout=3) as resp:
                self.assertEqual(resp.status, 200)
                body = json.loads(resp.read().decode("utf-8"))
                self.assertIn("/ship", body["detail"]["markdown"])

            with self.assertRaises(HTTPError) as ctx:
                urlopen(f"http://127.0.0.1:{port}/api/detail?kind=skill&id=../etc", timeout=3)
            self.assertEqual(ctx.exception.code, 404)

            with urlopen(f"http://127.0.0.1:{port}/api/sync-plan?kind=rule&id=global-rules", timeout=3) as resp:
                self.assertEqual(resp.status, 200)
                plan = json.loads(resp.read().decode("utf-8"))["plan"]
                self.assertEqual(plan["files"], ["rules/AGENTS.global.md"])

            # Unconfirmed POST to /api/sync-action must be rejected with 403
            req = Request(
                f"http://127.0.0.1:{port}/api/sync-action",
                data=json.dumps({"kind": "rule", "id": "global-rules", "confirmed": False}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with self.assertRaises(HTTPError) as ctx_forbid:
                urlopen(req, timeout=3)
            self.assertEqual(ctx_forbid.exception.code, 403)
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_execute_sync_action_in_isolated_bare_repo(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bare = root / "remote.git"
            home = root / "home"
            repo = home / ".local/share/codex-workbuddy-skills"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(bare)], check=True, capture_output=True)
            subprocess.run(["git", "clone", str(bare), str(repo)], check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
            (repo / "README.md").write_text("# test\n", encoding="utf-8")
            subprocess.run(["git", "add", "README.md"], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "push", "-u", "origin", "main"], cwd=repo, check=True, capture_output=True)

            # Add an untracked skill + an unrelated untracked file (must NOT be committed)
            (repo / "skills/new-skill").mkdir(parents=True)
            (repo / "skills/new-skill/SKILL.md").write_text("# new skill\n", encoding="utf-8")
            (repo / "unrelated.txt").write_text("leave me alone\n", encoding="utf-8")

            res = scanner.execute_sync_action("skill", "new-skill", home=home, repo_dir=repo)
            self.assertTrue(res["ok"], res)

            # Verify new-skill reached origin/main and unrelated.txt remained untracked
            r_tree = subprocess.run(["git", "ls-tree", "-r", "--name-only", "origin/main"], cwd=repo, capture_output=True, text=True)
            self.assertIn("skills/new-skill/SKILL.md", r_tree.stdout)
            self.assertNotIn("unrelated.txt", r_tree.stdout)

    def test_origin_main_baseline_and_work_only_partition(self) -> None:
        home_dev = {
            "device": {"id": "home-mac", "display_name": "Home Mac"},
            "rules": {"canonical_source": {"sha256_short": "oldrules0001", "mtime": "2026-12-08T10:00:00+08:00", "in_git_repo": True}},
            "skills": [
                {
                    "name": "mckinsey-design",
                    "description": "麦肯锡规范",
                    "category": "visual",
                    "category_label": "视觉与图表",
                    "scope": "shared",
                    "content_sha_short": "oldsha0001",
                    "mtime": "2026-12-08T23:32:00+08:00",
                    "github_synced": True,
                    "mounts": {"codex": "symlink_ok", "antigravity": "symlink_ok"},
                }
            ],
            "automations": [],
        }
        work_raw = {
            "device": {"id": "lukes-work-mac", "display_name": "Work Mac"},
            "clients": [
                {"id": "codex", "name": "Codex", "installed": True, "rules_status": "synced"},
                {"id": "antigravity", "name": "Antigravity", "installed": True, "rules_status": "synced"},
            ],
            "rules": {"source_sha256_short": "newrules9999", "source_mtime": "2026-12-09T11:14:00+08:00", "source_in_git_repo": True},
            "skills": [
                {
                    "name": "mckinsey-design",
                    "description": "麦肯锡规范",
                    "category": "visual",
                    "category_label": "视觉与图表",
                    "scope": "shared",
                    "content_sha_short": "newsha9999",
                    "mtime": "2026-12-09T11:14:29+08:00",
                    "github_synced": True,
                    "apps": ["codex", "antigravity"],
                },
                {
                    "name": "video-ingest",
                    "description": "视频素材导入",
                    "category": "workflow",
                    "category_label": "工作流与效率",
                    "scope": "shared",
                    "content_sha_short": "vidsha1111",
                    "mtime": "2026-12-08T23:25:29+08:00",
                    "github_synced": True,
                    "apps": [],
                },
                {
                    "name": "antlog-skill",
                    "description": "埋点研发助手",
                    "category": "ant_work",
                    "category_label": "蚂蚁专属",
                    "scope": "work_only",
                    "content_sha_short": "antsha0001",
                    "mtime": "2026-07-20T10:36:15+08:00",
                    "github_synced": False,
                    "apps": ["codex", "antigravity"],
                },
            ],
            "automations": [],
        }
        work_dev = scanner.normalize_remote_snapshot(work_raw)
        # Empty apps list must explicitly mark installed clients as missing
        vid = next(s for s in work_dev["skills"] if s["name"] == "video-ingest")
        self.assertEqual(vid["mounts"].get("codex"), "missing")
        self.assertEqual(vid["mounts"].get("antigravity"), "missing")

        origin_baselines = {
            "ref": "origin/main",
            "skills": {
                "mckinsey-design": {"sha_short": "newsha9999", "commit_at": "2026-12-09T11:14:29+08:00"},
            },
            "rules": {"sha_short": "newrules9999", "commit_at": "2026-12-09T11:14:00+08:00"},
        }
        diff = scanner.compute_cross_device_diff([home_dev, work_dev], origin_baselines=origin_baselines)
        md = next(u for u in diff["unified_skills"] if u["name"] == "mckinsey-design")
        # Work Mac pushed newer commit to origin/main -> baseline MUST be origin/main (newsha9999), NOT stale home-mac
        self.assertEqual(md["canonical_sha_short"], "newsha9999")
        self.assertEqual(md["canonical_source"], "origin/main")
        self.assertEqual(diff["rules_baseline"]["canonical_sha_short"], "newrules9999")

        ant = next(u for u in diff["unified_skills"] if u["name"] == "antlog-skill")
        self.assertEqual(ant["scope"], "work_only")
        self.assertEqual(ant["category"], "ant_work")
        self.assertEqual(ant["category_label"], "蚂蚁专属")

    def test_http_server_is_strictly_read_only_and_serves_state(self) -> None:
        httpd = create_server("127.0.0.1", 0)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            with urlopen(f"http://127.0.0.1:{port}/api/health", timeout=3) as resp:
                self.assertEqual(resp.status, 200)
                self.assertTrue(json.loads(resp.read().decode("utf-8"))["read_only"])

            with urlopen(f"http://127.0.0.1:{port}/api/state?remote=0", timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                body = json.loads(resp.read().decode("utf-8"))
                self.assertIn("verdict", body)
                self.assertIn("local_device", body)

            with urlopen(f"http://127.0.0.1:{port}/", timeout=3) as resp:
                self.assertEqual(resp.status, 200)
                html = resp.read().decode("utf-8")
                self.assertIn("<title>Agent Sync</title>", html)

            # Reject POST with 405
            req = Request(f"http://127.0.0.1:{port}/api/state", data=b"{}", method="POST")
            with self.assertRaises(HTTPError) as ctx:
                urlopen(req, timeout=3)
            self.assertEqual(ctx.exception.code, 405)

            # Reject path traversal
            with self.assertRaises(HTTPError) as ctx2:
                urlopen(f"http://127.0.0.1:{port}/../scanner.py", timeout=3)
            self.assertEqual(ctx2.exception.code, 404)
        finally:
            httpd.shutdown()
            httpd.server_close()


if __name__ == "__main__":
    unittest.main()
