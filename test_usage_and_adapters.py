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

            # daily-helper: 4 codex sessions + 1 workbuddy day = 5 hits -> frequent, not recommended for cleanup
            self.assertEqual(by_name["daily-helper"]["usage"]["tier"], "frequent")
            self.assertGreaterEqual(by_name["daily-helper"]["usage"]["hits_30d"], 5)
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


if __name__ == "__main__":
    unittest.main()
