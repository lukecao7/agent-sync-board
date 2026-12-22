#!/usr/bin/env python3
"""Unit tests for v2.8.0 expanded adapters (Trae, Doubao Work, OpenCode, Alibaba suite)
and privacy-safe local Skill usage analytics + cleanup recommendations."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent / "helper"))
import agent_sync_helper as helper


def _write_skill(root: Path, name: str, desc: str = "demo skill", *, age_days: int = 0) -> Path:
    sdir = root / name
    sdir.mkdir(parents=True, exist_ok=True)
    md = sdir / "SKILL.md"
    md.write_text(f"---\nname: {name}\ndescription: {desc}\n---\n\n# {name}\n", encoding="utf-8")
    if age_days > 0:
        old_ts = time.time() - age_days * 86400
        os.utime(md, (old_ts, old_ts))
        os.utime(sdir, (old_ts, old_ts))
    return sdir


class ExpandedAdaptersTests(unittest.TestCase):
    def test_trae_cn_and_qoderwork_and_qwenpaw_resolve_active_variant_primary_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            # Trae CN installed without ~/.trae
            (home / ".trae-cn").mkdir(parents=True)
            _write_skill(home / ".trae-cn/skills", "cn-skill", "Trae CN skill")
            # QoderWork installed without ~/.qoder
            (home / ".qoderwork/skills").mkdir(parents=True)
            # QwenPaw installed without ~/.copaw
            (home / ".qwenpaw/skill_pool").mkdir(parents=True)
            # Lingma, Qwen Code, OpenCode, Doubao Work
            (home / ".lingma/skills").mkdir(parents=True)
            (home / ".qwen/skills").mkdir(parents=True)
            (home / ".opencode/skills").mkdir(parents=True)
            (home / ".doubao/skills").mkdir(parents=True)

            adapters = {a["id"]: a for a in helper.CLIENT_ADAPTERS}
            for cid in ("trae", "qoder", "copaw", "lingma", "qwen_code", "opencode", "doubao_work"):
                self.assertTrue(helper.is_adapter_installed(home, adapters[cid]), f"{cid} should be detected")

            self.assertEqual(helper.resolve_primary_skill_dir(home, adapters["trae"]), home / ".trae-cn/skills")
            self.assertEqual(helper.resolve_primary_skill_dir(home, adapters["qoder"]), home / ".qoderwork/skills")
            self.assertEqual(helper.resolve_primary_skill_dir(home, adapters["copaw"]), home / ".qwenpaw/skill_pool")
            self.assertEqual(helper.resolve_primary_skill_dir(home, adapters["doubao_work"]), home / ".doubao/skills")

            # Rule targets should pick existing variant ~/.trae-cn/user_rules.md, not phantom ~/.trae
            trae_rules = [p for p, _ in helper.discover_client_rule_paths(home, adapters["trae"])]
            self.assertEqual(trae_rules, [home / ".trae-cn/user_rules.md"])

            # Non-Windows must never include literal %APPDATA% paths
            if sys.platform != "win32":
                doubao_dirs = helper.discover_client_skill_dirs(home, adapters["doubao_work"])
                self.assertTrue(all("%" not in str(p) for p in doubao_dirs))


class LocalSkillUsageTests(unittest.TestCase):
    def test_usage_counts_real_tool_calls_ignores_system_prompt_preamble_and_strips_on_ledger(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            # Install Codex + WorkBuddy with 3 skills: active, idle (>14d), and newly installed (<14d)
            _write_skill(home / ".codex/skills", "daily-helper", "used often", age_days=40)
            _write_skill(home / ".codex/skills", "dusty-template", "never used", age_days=45)
            _write_skill(home / ".codex/skills", "fresh-skill", "just installed", age_days=3)

            # Create 6 Codex sessions so scanned_sessions >= 5:
            # - Every session lists ALL 3 skills in Available skills preamble (must NOT count as used!)
            # - 4 sessions actually read daily-helper/SKILL.md via custom_tool_call
            sess_dir = home / ".codex/sessions/2026/12/18"
            sess_dir.mkdir(parents=True)
            for i in range(6):
                lines = [
                    json.dumps({
                        "type": "response_item",
                        "payload": {
                            "role": "user",
                            "content": "# AGENTS.md Available skills: - daily-helper (/u/.codex/skills/daily-helper/SKILL.md) - dusty-template (/u/.codex/skills/dusty-template/SKILL.md) - fresh-skill (/u/.codex/skills/fresh-skill/SKILL.md)",
                        },
                    })
                ]
                if i < 4:
                    lines.append(
                        json.dumps({
                            "type": "response_item",
                            "payload": {
                                "type": "custom_tool_call",
                                "name": "exec_command",
                                "arguments": {"cmd": "cat ~/.codex/skills/daily-helper/SKILL.md"},
                            },
                        })
                    )
                (sess_dir / f"rollout-{i}.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

            # Also verify WorkBuddy usage-log.json integration
            wb_dir = home / ".workbuddy"
            wb_dir.mkdir(parents=True)
            today_str = time.strftime("%Y-%m-%d")
            (wb_dir / "usage-log.json").write_text(
                json.dumps({
                    "version": 1,
                    "activeDays": [today_str],
                    "skills": {
                        "daily-helper": {
                            "id": "daily-helper",
                            "type": "skill",
                            "lastUsedDate": today_str,
                            "recentDates": [today_str],
                        }
                    },
                }),
                encoding="utf-8",
            )

            snap = helper.collect_device_snapshot(home=home)
            by_name = {s["name"]: s for s in snap["skills"]}

            # daily-helper: 4 codex sessions + 1 workbuddy day = 5 hits -> keep, not recommended for cleanup
            self.assertEqual(by_name["daily-helper"]["usage"]["tier"], "keep")
            self.assertGreaterEqual(by_name["daily-helper"]["usage"]["hits_30d"], 5)
            self.assertGreaterEqual(by_name["daily-helper"]["usage"]["hits_90d"], 5)
            self.assertFalse(by_name["daily-helper"]["usage"]["recommend_cleanup"])
            self.assertIn("codex", by_name["daily-helper"]["usage"]["clients_used"])
            self.assertIn("workbuddy", by_name["daily-helper"]["usage"]["clients_used"])

            # dusty-template: listed in preamble only, 0 real calls, 45d old -> unused + recommend_cleanup=True
            self.assertEqual(by_name["dusty-template"]["usage"]["hits_30d"], 0)
            self.assertEqual(by_name["dusty-template"]["usage"]["tier"], "unused")
            self.assertTrue(by_name["dusty-template"]["usage"]["recommend_cleanup"])
            self.assertTrue(any(".codex/skills/dusty-template" in loc["path"] for loc in by_name["dusty-template"]["locations"]))

            # fresh-skill: 0 calls but only 3d old -> new, protected from false cleanup recommendation
            self.assertEqual(by_name["fresh-skill"]["usage"]["tier"], "new")
            self.assertFalse(by_name["fresh-skill"]["usage"]["recommend_cleanup"])

            # Privacy check: sanitize_snapshot_for_ledger must strip usage, locations, and usage_summary
            san = helper.sanitize_snapshot_for_ledger(snap, home)
            self.assertNotIn("usage_summary", san.get("meta", {}))
            for s in san["skills"]:
                self.assertNotIn("usage", s)
                self.assertNotIn("locations", s)

    def test_low_session_count_prevents_false_cleanup_recommendation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            _write_skill(home / ".codex/skills", "old-but-no-logs", "skill on fresh logs", age_days=60)
            snap = helper.collect_device_snapshot(home=home)
            u = snap["skills"][0]["usage"]
            self.assertEqual(u["tier"], "unknown")
            self.assertFalse(u["recommend_cleanup"])

    def test_streaming_over_2mb_unicode_codex_opencode_claude_and_secure_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            _write_skill(home / ".codex/skills", "zzz-tail-skill", "invoked past 2MB", age_days=40)
            _write_skill(home / ".codex/skills", "文案润色", "chinese skill name", age_days=40)
            _write_skill(home / ".codex/skills", "slash-skill", "triggered via event_msg", age_days=40)
            _write_skill(home / ".codex/skills", "opencode-skill", "read by opencode json", age_days=40)
            _write_skill(home / ".codex/skills", "false-pos-skill", "only in tool_result", age_days=40)

            # 1) >2.2 MB Codex session with 100 bogus /noise tokens + tail invocation + stringified arguments + event_msg
            sess_dir = home / ".codex/sessions/2026/12/19"
            sess_dir.mkdir(parents=True)
            filler = "x" * 4096
            big_lines = [
                json.dumps({
                    "type": "event_msg",
                    "payload": {
                        "type": "user_message",
                        "message": " ".join(f"/noise-tok-{i}" for i in range(100)) + " 请用 /slash-skill 处理一下",
                    },
                })
            ]
            for i in range(560):
                big_lines.append(json.dumps({"type": "response_item", "payload": {"type": "assistant", "content": f"pad-{i}-{filler}"}}))
            # Tail invocations past 2.2 MB
            big_lines.append(json.dumps({
                "type": "response_item",
                "payload": {
                    "type": "function_call",
                    "name": "exec_command",
                    "arguments": json.dumps({"cmd": "cat ~/.codex/skills/zzz-tail-skill/SKILL.md"}),
                },
            }))
            big_lines.append(json.dumps({
                "type": "response_item",
                "payload": {
                    "type": "function_call",
                    "name": "exec_command",
                    "arguments": json.dumps({"cmd": "cat ~/.codex/skills/文案润色/SKILL.md"}, ensure_ascii=False),
                },
            }))
            big_file = sess_dir / "big-rollout.jsonl"
            big_file.write_text("\n".join(big_lines) + "\n", encoding="utf-8")
            self.assertGreater(big_file.stat().st_size, 2_200_000)

            # 2) Claude Code session with tool_result inside role=user (must NOT trigger false-pos-skill)
            cl_dir = home / ".claude/projects/demo"
            cl_dir.mkdir(parents=True)
            for i in range(4):
                (cl_dir / f"s-{i}.jsonl").write_text(
                    json.dumps({
                        "type": "user",
                        "message": {
                            "role": "user",
                            "content": [
                                {
                                    "type": "tool_result",
                                    "content": "Found ~/.codex/skills/false-pos-skill/SKILL.md and /false-pos-skill",
                                }
                            ],
                        },
                    }) + "\n",
                    encoding="utf-8",
                )

            # 3) OpenCode whole-file .json with state.input (hit) and state.output (must NOT hit)
            oc_dir = home / ".config/opencode/storage/part"
            oc_dir.mkdir(parents=True)
            (oc_dir / "part1.json").write_text(
                json.dumps({
                    "type": "tool",
                    "tool": "read",
                    "state": {
                        "input": {"filePath": "~/.config/opencode/skills/opencode-skill/SKILL.md"},
                        "output": "Unrelated ~/.codex/skills/false-pos-skill/SKILL.md",
                    },
                }),
                encoding="utf-8",
            )

            snap = helper.collect_device_snapshot(home=home)
            by_name = {s["name"]: s for s in snap["skills"]}

            self.assertEqual(by_name["zzz-tail-skill"]["usage"]["hits_30d"], 1)
            self.assertEqual(by_name["文案润色"]["usage"]["hits_30d"], 1)
            self.assertEqual(by_name["slash-skill"]["usage"]["hits_30d"], 1)
            self.assertEqual(by_name["opencode-skill"]["usage"]["hits_30d"], 1)
            self.assertEqual(by_name["false-pos-skill"]["usage"]["hits_30d"], 0)
            self.assertTrue(by_name["false-pos-skill"]["usage"]["recommend_cleanup"])

            # Verify usage-cache.json contains zero unmatched noise tokens and has 0o600 permissions on POSIX
            cache_file = home / ".agent-sync/usage-cache.json"
            self.assertTrue(cache_file.is_file())
            cache_raw = cache_file.read_text(encoding="utf-8")
            self.assertNotIn("noise-tok-", cache_raw)
            if os.name != "nt":
                self.assertEqual(cache_file.stat().st_mode & 0o777, 0o600)

            # Verify get_item_detail does not corrupt or overwrite usage-cache.json known_skills
            detail = helper.get_item_detail("skill", "zzz-tail-skill", home=home)
            self.assertIsNotNone(detail)
            self.assertEqual(detail["usage"]["hits_30d"], 1)
            cache_after = json.loads(cache_file.read_text(encoding="utf-8"))
            self.assertGreaterEqual(len(cache_after.get("known_skills", [])), 5)

    def test_workbuddy_dedup_and_local_mtime_grace_and_multivariant_align_and_purge(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            # Multi-variant Trae + Trae CN with conflicting copies -> align clears local_conflict
            _write_skill(home / ".trae/skills", "dual-skill", "newer v2", age_days=1)
            _write_skill(home / ".trae-cn/skills", "dual-skill", "older v1", age_days=20)
            (home / ".trae/skills/dual-skill/SKILL.md").write_text("---\nname: dual-skill\ndescription: v2\n---\nnew body\n", encoding="utf-8")

            # WorkBuddy usage-log.json with stale >60d activeDays (ignored) + today hit + same-day trace (deduped)
            wb_dir = home / ".workbuddy"
            (wb_dir / "traces").mkdir(parents=True)
            today_str = time.strftime("%Y-%m-%d")
            (wb_dir / "usage-log.json").write_text(
                json.dumps({
                    "version": 1,
                    "activeDays": ["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", today_str],
                    "skills": {
                        "dual-skill": {"lastUsedDate": today_str, "recentDates": [today_str]},
                    },
                }),
                encoding="utf-8",
            )
            (wb_dir / "traces/today.jsonl").write_text(
                json.dumps({
                    "type": "tool_use",
                    "input": {"file_path": "~/.trae/skills/dual-skill/SKILL.md"},
                }) + "\n",
                encoding="utf-8",
            )

            # Folder sync with an old 45d folder skill that was just copied locally today -> must keep 14d grace period
            sync_folder = home / "CloudSync"
            _write_skill(sync_folder / "skills", "just-pulled", "old in cloud, fresh locally", age_days=45)
            _write_skill(home / ".trae/skills", "just-pulled", "old in cloud, fresh locally", age_days=0)
            # Ensure identical content so github_synced=True (folder_synced) while local disk mtime is today
            (home / ".trae/skills/just-pulled/SKILL.md").write_text(
                (sync_folder / "skills/just-pulled/SKILL.md").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            cfg = helper.load_config(home)
            cfg["mode"] = "folder"
            cfg["sync_folder_dir"] = str(sync_folder)
            helper.save_config(home, cfg)

            # Add 5 codex sessions so scanned_sessions >= 5
            cdir = home / ".codex/sessions/2026/12/19"
            cdir.mkdir(parents=True)
            for i in range(5):
                (cdir / f"s{i}.jsonl").write_text('{"type":"event_msg","payload":{"type":"user_message","message":"hi"}}\n', encoding="utf-8")

            snap1 = helper.collect_device_snapshot(home=home)
            by_name1 = {s["name"]: s for s in snap1["skills"]}
            # Trae + Trae CN initially conflict and BOTH locations are reported
            self.assertTrue(by_name1["dual-skill"]["local_conflict"])
            loc_paths = [l["path"] for l in by_name1["dual-skill"]["locations"]]
            self.assertTrue(any(".trae/skills/dual-skill" in p for p in loc_paths))
            self.assertTrue(any(".trae-cn/skills/dual-skill" in p for p in loc_paths))
            # WorkBuddy same-day trace + usage-log.json deduplicated to 1 hit (not 2)
            self.assertEqual(by_name1["dual-skill"]["usage"]["hits_30d"], 1)
            # Stale 2024 activeDays must NOT inflate scanned_sessions (1 today + 1 trace + 5 codex = 7, not 12)
            self.assertEqual(snap1["meta"]["usage_summary"]["scanned_sessions"], 7)
            # just-pulled is fresh locally despite 45d sync folder mtime -> tier == "new", NOT recommend_cleanup
            self.assertEqual(by_name1["just-pulled"]["usage"]["tier"], "new")
            self.assertFalse(by_name1["just-pulled"]["usage"]["recommend_cleanup"])

            # Aligning dual-skill updates BOTH ~/.trae and ~/.trae-cn and clears local_conflict
            store_src = home / ".agent-sync/store/skills/dual-skill"
            _write_skill(home / ".agent-sync/store/skills", "dual-skill", "canonical v2", age_days=0)
            adapters = helper.get_all_adapters(cfg)
            helper.align_skill_symlinks_local(home, adapters, store_src, "dual-skill", home / ".agent-sync/backups/test")
            snap2 = helper.collect_device_snapshot(home=home)
            by_name2 = {s["name"]: s for s in snap2["skills"]}
            self.assertFalse(by_name2["dual-skill"]["local_conflict"])

            # uninstall_helper(--purge-config) must clean up usage-cache.json
            import uninstall_helper
            cache_file = home / ".agent-sync/usage-cache.json"
            self.assertTrue(cache_file.is_file())
            uninstall_helper.uninstall_helper(home=home, purge_config=True, skip_launchctl=True)
            self.assertFalse(cache_file.exists())

    def test_simplified_30d_1_or_90d_5_keep_rule_and_new_grace(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            _write_skill(home / ".codex/skills", "quarterly-keep", "used 5 times in 31-90d", age_days=100)
            _write_skill(home / ".codex/skills", "quarterly-miss", "used 4 times in 31-90d", age_days=100)
            _write_skill(home / ".codex/skills", "recent-once", "used once in 30d", age_days=100)
            _write_skill(home / ".codex/skills", "brand-new", "0 hits, installed 5d ago", age_days=5)

            sess_dir = home / ".codex/sessions/2026/10/20"
            sess_dir.mkdir(parents=True)
            now = time.time()
            ts_50d = now - 50 * 86400
            ts_10d = now - 10 * 86400

            for i in range(5):
                skills_hit = ["quarterly-keep"] + (["quarterly-miss"] if i < 4 else [])
                lines = [
                    json.dumps({
                        "type": "response_item",
                        "payload": {
                            "type": "function_call",
                            "name": "exec_command",
                            "arguments": {"cmd": " ".join(f"cat ~/.codex/skills/{n}/SKILL.md" for n in skills_hit)},
                        },
                    })
                ]
                fp = sess_dir / f"old-{i}.jsonl"
                fp.write_text("\n".join(lines) + "\n", encoding="utf-8")
                os.utime(fp, (ts_50d, ts_50d))

            recent_fp = sess_dir / "recent-0.jsonl"
            recent_fp.write_text(
                json.dumps({
                    "type": "response_item",
                    "payload": {
                        "type": "function_call",
                        "name": "exec_command",
                        "arguments": {"cmd": "cat ~/.codex/skills/recent-once/SKILL.md"},
                    },
                }) + "\n",
                encoding="utf-8",
            )
            os.utime(recent_fp, (ts_10d, ts_10d))

            snap = helper.collect_device_snapshot(home=home)
            by_name = {s["name"]: s for s in snap["skills"]}

            self.assertEqual(by_name["quarterly-keep"]["usage"]["hits_30d"], 0)
            self.assertEqual(by_name["quarterly-keep"]["usage"]["hits_90d"], 5)
            self.assertEqual(by_name["quarterly-keep"]["usage"]["tier"], "keep")
            self.assertFalse(by_name["quarterly-keep"]["usage"]["recommend_cleanup"])

            self.assertEqual(by_name["quarterly-miss"]["usage"]["hits_30d"], 0)
            self.assertEqual(by_name["quarterly-miss"]["usage"]["hits_90d"], 4)
            self.assertEqual(by_name["quarterly-miss"]["usage"]["tier"], "unused")
            self.assertTrue(by_name["quarterly-miss"]["usage"]["recommend_cleanup"])

            self.assertEqual(by_name["recent-once"]["usage"]["hits_30d"], 1)
            self.assertEqual(by_name["recent-once"]["usage"]["tier"], "keep")
            self.assertFalse(by_name["recent-once"]["usage"]["recommend_cleanup"])

            self.assertEqual(by_name["brand-new"]["usage"]["hits_90d"], 0)
            self.assertEqual(by_name["brand-new"]["usage"]["tier"], "new")
            self.assertFalse(by_name["brand-new"]["usage"]["recommend_cleanup"])

    def test_scans_all_recent_sessions_without_per_client_file_cap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            _write_skill(home / ".codex/skills", "deep-history-skill", "used only in oldest recent session", age_days=40)
            sess_dir = home / ".codex/sessions/2026/12/01"
            sess_dir.mkdir(parents=True)
            now = time.time()
            # Create 100 newer filler sessions (> old 80/client cap) plus 1 oldest session calling the skill
            for i in range(100):
                fp = sess_dir / f"filler-{i:03d}.jsonl"
                fp.write_text('{"type":"event_msg","payload":{"type":"user_message","message":"hi"}}\n', encoding="utf-8")
                ts = now - (i + 1) * 3600
                os.utime(fp, (ts, ts))
            oldest = sess_dir / "oldest-hit.jsonl"
            oldest.write_text(
                json.dumps({
                    "type": "response_item",
                    "payload": {
                        "type": "function_call",
                        "name": "exec_command",
                        "arguments": {"cmd": "cat ~/.codex/skills/deep-history-skill/SKILL.md"},
                    },
                }) + "\n",
                encoding="utf-8",
            )
            ts_old = now - 20 * 86400
            os.utime(oldest, (ts_old, ts_old))

            snap = helper.collect_device_snapshot(home=home)
            u = snap["skills"][0]["usage"]
            self.assertEqual(snap["meta"]["usage_summary"]["scanned_sessions"], 101)
            self.assertEqual(u["hits_30d"], 1)
            self.assertEqual(u["tier"], "keep")
            self.assertFalse(u["recommend_cleanup"])


if __name__ == "__main__":
    unittest.main()
