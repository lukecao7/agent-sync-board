#!/usr/bin/env python3
"""Automated test suite for Agent Sync V1 helper, multi-agent adapters, sensitivity guard, and HTTP security."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

BASE_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE_DIR / "helper"))

import agent_sync_helper as helper  # noqa: E402
import install_helper  # noqa: E402
import uninstall_helper  # noqa: E402


class TestAgentSyncV1(unittest.TestCase):
    def _write(self, path: Path, content: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def test_multi_agent_single_machine_local_align_without_codex_or_github(self) -> None:
        """Users with Claude Code + Cursor + OpenClaw + Hermes (no Codex, no GitHub) work out of the box."""
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            # Set up 4 clients (no Codex, no GitHub!)
            self._write(
                home / ".claude/CLAUDE.md",
                "# 协作规范\n\n- 默认使用简体中文并先给结论。\n- 改动前先验证真实结果。\n",
            )
            self._write(
                home / ".claude/skills/plain-writing/SKILL.md",
                "---\nname: plain-writing\ndescription: 中文表达去套话规范\n---\n\n# Plain Writing\n",
            )
            (home / ".cursor/skills").mkdir(parents=True)
            (home / ".openclaw/workspace").mkdir(parents=True)
            self._write(home / ".openclaw/workspace/AGENTS.md", "# OpenClaw 独有配置\n\n- 保留此段\n")
            self._write(home / ".hermes/SOUL.md", "# Hermes Persona\n\nYou are thoughtful and direct.\n")
            self._write(
                home / ".hermes/skills/ops/deploy-helper/SKILL.md",
                "---\nname: deploy-helper\ndescription: 通用发布清单\n---\n\n# Deploy\n",
            )

            # Also register a custom client via config.json
            cfg = helper.load_config(home)
            cfg["custom_clients"] = [
                {
                    "id": "my_agent",
                    "name": "MyAgent",
                    "detect_dirs": ["~/.myagent"],
                    "skills_dir": "~/.myagent/skills",
                    "rules_file": "~/.myagent/RULES.md",
                }
            ]
            helper.save_config(home, cfg)
            (home / ".myagent/skills").mkdir(parents=True)

            board = helper.build_board_state(home=home)
            self.assertFalse(board["cross_device_enabled"])
            self.assertFalse(board["github_enabled"])
            self.assertEqual(board["data_source"], "local_live")

            client_ids = {c["id"] for c in board["local_device"]["clients"]}
            self.assertEqual(client_ids, {"claude_code", "cursor", "openclaw", "hermes", "my_agent"})
            self.assertNotIn("codex", client_ids)

            # Nested Hermes skill + Claude skill both discovered
            skills = {s["name"]: s for s in board["cross_device_diff"]["unified_skills"]}
            self.assertIn("plain-writing", skills)
            self.assertIn("deploy-helper", skills)
            self.assertEqual(skills["plain-writing"]["local"]["mounts"]["cursor"], "missing")

            # Execute single-machine local skill align to Cursor (and all installed clients)
            res = helper.execute_action(home=home, repo=None, action="align_local", kind="skill", item_id="plain-writing")
            self.assertTrue(res["ok"], res)
            self.assertTrue((home / ".cursor/skills/plain-writing/SKILL.md").is_file())
            self.assertTrue((home / ".myagent/skills/plain-writing/SKILL.md").is_file())

            # Execute non-destructive local rules align — must preserve Hermes SOUL.md & OpenClaw AGENTS.md!
            r_res = helper.execute_action(home=home, repo=None, action="align_local", kind="rule", item_id="global-rules")
            self.assertTrue(r_res["ok"], r_res)
            cursor_mdc = (home / ".cursor/rules/agent-sync-global.mdc").read_text(encoding="utf-8")
            self.assertIn("alwaysApply: true", cursor_mdc)
            self.assertIn("默认使用简体中文并先给结论", cursor_mdc)

            hermes_soul = (home / ".hermes/SOUL.md").read_text(encoding="utf-8")
            self.assertIn("You are thoughtful and direct.", hermes_soul)
            self.assertIn(helper.RULE_MARKER_START, hermes_soul)

            oc_agents = (home / ".openclaw/workspace/AGENTS.md").read_text(encoding="utf-8")
            self.assertIn("保留此段", oc_agents)
            self.assertIn(helper.RULE_MARKER_START, oc_agents)

            # Re-scan: all 5 clients now have synced global rules!
            board2 = helper.build_board_state(home=home)
            self.assertTrue(board2["local_device"]["rules"]["all_installed_targets_synced"])

    def test_shared_rule_wrappers_and_private_sections(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            body = "- Keep changes small.\n- Check the result."
            full = "# Preferences\n\n" + body
            stale_extra = full + "\n\n# 说人话\n- Stale duplicate section."
            marker = (f"{helper.LEGACY_RULE_MARKER_START}\n## 全局协作偏好\n{body}\n"
                      f"{helper.LEGACY_RULE_MARKER_END}\nPrivate memory")
            self._write(home / ".codex/AGENTS.md", full)
            self._write(home / ".workbuddy/MEMORY.md", marker)
            (home / ".agents").mkdir()
            self._write(home / ".gemini/GEMINI.md", stale_extra)

            # Pure system-level rule files (GEMINI.md) with extra unmanaged sections MUST be flagged drifted!
            snap = helper.collect_device_snapshot(home=home)
            self.assertFalse(snap["rules"]["all_installed_targets_synced"])
            clients_map = {c["id"]: c["rules_status"] for c in snap["clients"]}
            self.assertEqual(clients_map["antigravity"], "drifted")
            self.assertEqual(clients_map["workbuddy"], "synced")

            opts = dict(home=home, repo=None, action="align_local", kind="rule", item_id="global-rules")
            plan = helper.preview_action_plan(**opts)
            self.assertTrue(plan["review"] and plan["read_only_plan"] and plan["can_manual_merge"])
            self.assertIn("Stale duplicate section.", json.dumps(plan, ensure_ascii=False))
            self.assertNotIn("Private memory", json.dumps(plan, ensure_ascii=False))
            self.assertFalse(helper.execute_action(**opts)["ok"])

            # Pure rule vs mixed memory semantics
            self.assertTrue(helper.is_rule_target_synced(marker, full, mixed_content=True))
            self.assertFalse(helper.is_rule_target_synced(marker, full, mixed_content=False))
            self.assertFalse(helper.is_rule_target_synced(stale_extra, full, mixed_content=False))
            self.assertFalse(helper.is_rule_target_synced(full + "\n- Additional rule", body))
            self.assertFalse(helper.is_rule_target_synced(full + " Changed.", body))
            self.assertFalse(helper.is_rule_target_synced(helper.build_synced_rule_content("", stale_extra), body))

            # Explicit manual merge resolves pure rule files cleanly and preserves WorkBuddy private memory!
            merged = full + "\n- Confirm changes first."
            merge_res = helper.execute_action(
                home=home,
                repo=None,
                action="merge_rules",
                kind="rule",
                item_id="global-rules",
                merged_content=merged,
            )
            self.assertTrue(merge_res["ok"], merge_res)
            self.assertEqual((home / ".codex/AGENTS.md").read_text(encoding="utf-8").strip(), merged)
            self.assertEqual((home / ".gemini/GEMINI.md").read_text(encoding="utf-8").strip(), merged)
            self.assertNotIn("Stale duplicate section", (home / ".gemini/GEMINI.md").read_text(encoding="utf-8"))
            wb_after = (home / ".workbuddy/MEMORY.md").read_text(encoding="utf-8")
            self.assertIn("Private memory", wb_after)
            self.assertIn("Confirm changes first.", wb_after)

            snap_after = helper.collect_device_snapshot(home=home)
            self.assertTrue(snap_after["rules"]["all_installed_targets_synced"])
            self.assertEqual(helper.preview_action_plan(**opts)["files"], [])

    def test_different_skill_attachments_require_review_before_sync(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            a, b = (home / d / "skills/report" for d in (".codex", ".claude"))
            for folder in (a, b):
                self._write(folder / "SKILL.md", "# Reporting")
            opts = dict(home=home, repo=None, kind="skill", item_id="report")
            self.assertFalse(helper.preview_action_plan(action="align_local", **opts).get("review"))
            self._write(b / "assets/template.md", "New template")
            for action in ("align_local", "push", "pull"):
                plan = helper.preview_action_plan(action=action, **opts)
                self.assertTrue(plan["review"] and plan["read_only_plan"])
                self.assertEqual(len(plan["files"]), 2)
                self.assertNotIn("New template", json.dumps(plan))
                self.assertFalse(helper.execute_action(action=action, **opts)["ok"])
            self.assertFalse((a / "assets/template.md").exists())
            self.assertEqual((b / "assets/template.md").read_text(), "New template")

    def test_cached_checks_follow_content_not_modified_time(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            doc = folder / "SKILL.md"
            token = "ghp_" + "1234567890" + "abcdefghijklmnop"
            safe = "example " + "-" * len(token)
            self._write(doc, safe)
            old = doc.stat()
            def check():
                return helper.classify_skill_sensitivity("example", folder)

            self.assertFalse(check()["local_only"])
            self.assertFalse(check()["local_only"])
            self._write(doc, "example " + token)
            os.utime(doc, ns=(old.st_atime_ns, old.st_mtime_ns))
            self.assertIn("secret_material", check()["reasons"])
            override = helper.classify_skill_sensitivity("example", folder, sync_allowed_overrides={"example"})
            self.assertTrue(override["local_only"])
            self._write(doc, safe)
            self.assertFalse(check()["local_only"])
            (folder / ".nosync").touch()
            self.assertTrue(check()["local_only"])
            (folder / ".nosync").unlink()
            self.assertFalse(check()["local_only"])

    def test_generalized_company_sensitive_skill_auto_classifier(self) -> None:
        """Generalized multi-signal classifier catches internal/sensitive skills without hardcoded company names."""
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            # 1. Internal network URL
            s1 = home / "skills/net-skill"
            self._write(s1 / "SKILL.md", "---\ndescription: 查询发布流水线\n---\n访问 https://deploy.corp.internal/api\n")
            c1 = helper.classify_skill_sensitivity("net-skill", s1)
            self.assertTrue(c1["local_only"])
            self.assertTrue(c1["auto_detected"])
            self.assertIn("internal_network", c1["reasons"])

            # 2. Private IP
            s2 = home / "skills/ip-skill"
            self._write(s2 / "SKILL.md", "---\ndescription: 内网数据库查询\n---\n连接 10.24.8.12:3306\n")
            c2 = helper.classify_skill_sensitivity("ip-skill", s2)
            self.assertTrue(c2["local_only"])
            self.assertIn("internal_network", c2["reasons"])

            # 3. Explicit internal policy text
            s3 = home / "skills/policy-skill"
            self._write(s3 / "SKILL.md", "---\ndescription: 内部审核规范\n---\n本文档仅限公司内部使用，禁止外传。\n")
            c3 = helper.classify_skill_sensitivity("policy-skill", s3)
            self.assertTrue(c3["local_only"])
            self.assertIn("internal_policy", c3["reasons"])

            # 4. Explicit frontmatter / .nosync marker
            s4 = home / "skills/marker-skill"
            self._write(s4 / "SKILL.md", "---\ninternal: true\ndescription: Private helper\n---\nHello\n")
            c4 = helper.classify_skill_sensitivity("marker-skill", s4)
            self.assertTrue(c4["local_only"])
            self.assertIn("explicit_marker", c4["reasons"])

            # 5. Clean public skill stays shared
            s5 = home / "skills/public-skill"
            self._write(s5 / "SKILL.md", "---\ndescription: 通用代码审查清单\n---\n检查单元测试与边界条件。\n")
            c5 = helper.classify_skill_sensitivity("public-skill", s5)
            self.assertFalse(c5["local_only"])

            # 6. User override allows syncing non-secret flagged skill, but NEVER overrides hardcoded API key
            c1_over = helper.classify_skill_sensitivity("net-skill", s1, sync_allowed_overrides={"net-skill"})
            self.assertFalse(c1_over["local_only"])

            s6 = home / "skills/secret-skill"
            fake_pat = "ghp_" + "1234567890" + "abcdefghijklmnop"
            self._write(s6 / "SKILL.md", f"---\ndescription: key\n---\ntoken = {fake_pat}\n")
            c6 = helper.classify_skill_sensitivity("secret-skill", s6, sync_allowed_overrides={"secret-skill"})
            self.assertTrue(c6["local_only"])
            self.assertIn("secret_material", c6["reasons"])

    def test_enterprise_intranet_suffixes_and_private_mcp_rpc_dependencies(self) -> None:
        """Catch enterprise -inc/-corp/-office domain suffixes and 4+ segment private MCP/RPC deps with zero false positives."""
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)

            # (a) Enterprise second-level domain suffixes
            for idx, sample_url in enumerate(
                [
                    "https://portal.acme-inc.com/pipelines",
                    "git@code.demo-corp.cn:platform/tool",
                    "api.beta-internal.net/v2/status",
                    "https://ops.team-office.org/metrics",
                    "https://wiki.group-intra.com.cn/docs",
                ]
            ):
                sdir = home / f"skills/suffix-{idx}"
                self._write(sdir / "SKILL.md", f"---\ndescription: Tool {idx}\n---\nEndpoint: {sample_url}\n")
                res = helper.classify_skill_sensitivity(f"suffix-{idx}", sdir)
                self.assertTrue(res["local_only"], f"expected local_only for {sample_url}")
                self.assertIn("internal_network", res["reasons"])

            # (b) Frontmatter private multi-segment MCP / RPC / HSF / SOFA / FaaS service dependencies
            s_mcp = home / "skills/dep-mcp"
            self._write(
                s_mcp / "SKILL.md",
                "---\nname: dep-mcp\ndescription: Data helper\nmcpDependencies:\n  - name: mcp.platform.data.query\n---\n# Query\n",
            )
            r_mcp = helper.classify_skill_sensitivity("dep-mcp", s_mcp)
            self.assertTrue(r_mcp["local_only"])
            self.assertIn("private_service_dependency", r_mcp["reasons"])
            self.assertIn("声明了企业内部私域 MCP / RPC 服务依赖", r_mcp["reason_summary"])

            s_rpc = home / "skills/dep-rpc"
            self._write(
                s_rpc / "SKILL.md",
                "---\nname: dep-rpc\nservice_dependencies: [rpc.trade.order.detail.v1]\n---\n# Order\n",
            )
            r_rpc = helper.classify_skill_sensitivity("dep-rpc", s_rpc)
            self.assertTrue(r_rpc["local_only"])
            self.assertIn("private_service_dependency", r_rpc["reasons"])

            s_hsf = home / "skills/dep-hsf"
            self._write(
                s_hsf / "SKILL.md",
                "---\nname: dep-hsf\ninternal_services:\n  - hsf.pay.core.gateway\n  - sofa.risk.engine.eval\n---\n# Gateway\n",
            )
            r_hsf = helper.classify_skill_sensitivity("dep-hsf", s_hsf)
            self.assertTrue(r_hsf["local_only"])
            self.assertIn("private_service_dependency", r_hsf["reasons"])

            # (c) Zero false positives on public / personal skills (including 2-3 segment public MCP names)
            s_pub = home / "skills/personal-writing"
            self._write(
                s_pub / "SKILL.md",
                "---\nname: personal-writing\ndescription: 中文文档与个人博客润色\nmcp_dependencies:\n  - mcp.figma.dev\n  - mcp.github\n---\n"
                "参考公开文档 https://github.com/example/guide 和 https://agentsync.vip 与 https://api.openai.com/v1\n",
            )
            r_pub = helper.classify_skill_sensitivity("personal-writing", s_pub)
            self.assertFalse(r_pub["local_only"], f"unexpected false positive: {r_pub}")

    def test_git_ls_tree_lists_remote_devices_and_origin_skills_with_v1_snapshot_compat(self) -> None:
        """git ls-tree with trailing slashes discovers origin/main skills and V1 legacy peer snapshots cleanly."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bare = root / "remote.git"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(bare)], check=True, capture_output=True)

            # Seed origin/main with two skills & rules
            seed = root / "seed"
            subprocess.run(["git", "clone", str(bare), str(seed)], check=True, capture_output=True)
            self._write(seed / "skills/ui-kit/SKILL.md", "---\ndescription: UI 规范\n---\n# UI Kit\n")
            self._write(seed / "skills/release-flow/SKILL.md", "---\ndescription: 发布流程\n---\n# Release\n")
            self._write(seed / "rules/AGENTS.global.md", "# Rules\n\n- Keep clear.\n")
            subprocess.run(["git", "add", "."], cwd=seed, check=True)
            subprocess.run(
                ["git", "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "seed main"],
                cwd=seed,
                check=True,
                capture_output=True,
            )
            subprocess.run(["git", "push", "-u", "origin", "main"], cwd=seed, check=True, capture_output=True)

            # Seed origin/sync-ledger orphan branch with a V1 legacy snapshot (apps list, no mounts/mount_versions)
            subprocess.run(["git", "checkout", "--orphan", "sync-ledger"], cwd=seed, check=True, capture_output=True)
            subprocess.run(["git", "rm", "-rf", "."], cwd=seed, check=True, capture_output=True)
            v1_snapshot = {
                "schema_version": "1.0",
                "device": {"id": "peer-work-mac", "display_name": "Work Mac", "platform": "macOS · arm64"},
                "clients": [
                    {"id": "codex", "name": "Codex", "installed": True, "rules_status": "synced"},
                    {"id": "antigravity", "name": "Antigravity", "installed": True, "rules_status": "synced"},
                ],
                "rules": {
                    "source_sha256_short": "deadbeef1234",
                    "source_mtime": "2026-12-10T10:00:00+08:00",
                    "source_in_git_repo": True,
                },
                "skills": [
                    {
                        "name": "ui-kit",
                        "description": "UI 规范",
                        "content_sha_short": "abc1234567",
                        "mtime": "2026-12-10T10:00:00+08:00",
                        "github_synced": True,
                        "apps": ["codex", "antigravity"],
                    }
                ],
                "automations": [],
            }
            self._write(seed / "devices/peer-work-mac.json", json.dumps(v1_snapshot, ensure_ascii=False, indent=2))
            subprocess.run(["git", "add", "devices/peer-work-mac.json"], cwd=seed, check=True)
            subprocess.run(
                ["git", "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "seed ledger"],
                cwd=seed,
                check=True,
                capture_output=True,
            )
            subprocess.run(["git", "push", "origin", "HEAD:refs/heads/sync-ledger"], cwd=seed, check=True, capture_output=True)

            # Local device clones bare repo with NO local skills installed yet
            home = root / "home"
            repo = home / ".agent-sync/repo"
            subprocess.run(["git", "clone", str(bare), str(repo)], check=True, capture_output=True)
            cfg = helper.load_config(home)
            cfg["mode"] = "github"
            cfg["github_repo"] = "alice/agent-sync-data"
            cfg["sync_repo_dir"] = str(repo)
            helper.save_config(home, cfg)
            (home / ".claude/skills").mkdir(parents=True)

            board = helper.build_board_state(home=home, repo_dir=repo, fetch_remote=True)
            # 1. Peer device discovered from devices/
            device_ids = [d["device"]["id"] for d in board["devices"]]
            self.assertIn("peer-work-mac", device_ids)
            self.assertEqual(len(board["devices"]), 2)

            # 2. Both origin/main skills discovered from skills/
            unified = {s["name"]: s for s in board["cross_device_diff"]["unified_skills"]}
            self.assertIn("ui-kit", unified)
            self.assertIn("release-flow", unified)
            self.assertIsNotNone(unified["ui-kit"]["origin_sha_short"])
            self.assertIsNotNone(unified["release-flow"]["origin_sha_short"])

            # 3. V1 apps list mapped cleanly to mounts & mount_versions
            peer_entry = unified["ui-kit"]["by_device"]["peer-work-mac"]
            self.assertEqual(peer_entry["mounts"], {"codex": "symlink_ok", "antigravity": "symlink_ok"})
            self.assertEqual(
                peer_entry["mount_versions"],
                {
                    "codex": {"sha": "abc1234567", "mtime": "2026-12-10T10:00:00+08:00"},
                    "antigravity": {"sha": "abc1234567", "mtime": "2026-12-10T10:00:00+08:00"},
                },
            )

            # 4. V1 remote rules normalized to canonical_source
            peer_dev = next(d for d in board["devices"] if d["device"]["id"] == "peer-work-mac")
            self.assertEqual(peer_dev["rules"]["canonical_source"]["sha256_short"], "deadbeef1234")

    def test_cross_device_github_sync_blocks_local_only_and_syncs_shared(self) -> None:
        """GitHub mode pushes shared skills, blocks internal local-only skills, and excludes them from sync-ledger."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bare = root / "remote.git"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(bare)], check=True, capture_output=True)

            # Seed bare remote with initial commit
            seed = root / "seed"
            subprocess.run(["git", "clone", str(bare), str(seed)], check=True, capture_output=True)
            self._write(seed / "README.md", "# Sync Data\n")
            self._write(seed / "rules/AGENTS.global.md", "# Rules\n\n- Be clear.\n")
            subprocess.run(["git", "add", "."], cwd=seed, check=True)
            subprocess.run(
                ["git", "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "init"],
                cwd=seed,
                check=True,
                capture_output=True,
            )
            subprocess.run(["git", "push", "-u", "origin", "main"], cwd=seed, check=True, capture_output=True)

            home = root / "home"
            repo = home / ".agent-sync/repo"
            subprocess.run(["git", "clone", str(bare), str(repo)], check=True, capture_output=True)
            cfg = helper.load_config(home)
            cfg["mode"] = "github"
            cfg["github_repo"] = "alice/agent-sync-data"
            cfg["sync_repo_dir"] = str(repo)
            helper.save_config(home, cfg)

            self._write(home / ".claude/skills/clean-skill/SKILL.md", "---\ndescription: 通用技能\n---\nHello world\n")
            self._write(
                home / ".claude/skills/corp-secret-tool/SKILL.md",
                "---\ndescription: 内网工具\n---\n仅限公司内部使用，访问 https://oa.corp.internal\n",
            )

            self._write(home / ".claude/skills/draft/SKILL.md", "first change")
            self._write(home / ".codex/skills/draft/SKILL.md", "independent change")
            self._write(home / ".claude/CLAUDE.md", "Ask before saving.")
            self._write(home / ".codex/AGENTS.md", "Save automatically.")
            batch = helper.preview_action_plan(home=home, repo=repo, action="push", kind="bundle", item_id="all-local")
            self.assertEqual(batch["files"], ["skills/clean-skill/"])

            # Sensitive skill push MUST be blocked!
            plan_blocked = helper.preview_action_plan(home=home, repo=repo, action="push", kind="skill", item_id="corp-secret-tool")
            self.assertIsNotNone(plan_blocked)
            self.assertTrue(plan_blocked["read_only_plan"])

            # Shared skill push succeeds & publishes ledger excluding corp-secret-tool!
            push_res = helper.execute_action(home=home, repo=repo, action="push", kind="skill", item_id="clean-skill")
            self.assertTrue(push_res["ok"], push_res)
            self.assertTrue(push_res["ledger"]["ok"])

            # Verify ledger JSON on remote sync-ledger branch does NOT contain corp-secret-tool
            raw_ledger = subprocess.run(
                ["git", "show", f"refs/heads/sync-ledger:devices/{cfg['device_id']}.json"],
                cwd=bare,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            self.assertIn("clean-skill", raw_ledger)
            self.assertNotIn("corp-secret-tool", raw_ledger)

    def test_hardened_http_server_blocks_wildcard_vercel_and_requires_token(self) -> None:
        """HTTP server serves UI locally, blocks evil.vercel.app CORS, and enforces X-Agent-Sync-Token on writes."""
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            self._write(home / ".claude/skills/demo-s/SKILL.md", "---\ndescription: 测试技能\n---\n# Demo\n")
            (home / ".cursor/skills").mkdir(parents=True)

            server, runtime = helper.create_helper_server(home=home, port=0)
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{port}"

                # 1. Serves static HTML UI directly on localhost (Safari-safe!)
                with urlopen(f"{base}/") as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("Agent Sync", resp.read().decode("utf-8"))

                # 2. Wildcard *.vercel.app MUST BE REJECTED (403)
                req_evil = Request(f"{base}/health", headers={"Origin": "https://evil-attacker.vercel.app"})
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(req_evil)
                self.assertEqual(ctx.exception.code, 403)

                # 3. Exact production origin allowed & returns token
                req_ok = Request(f"{base}/health", headers={"Origin": helper.DEFAULT_BOARD_ORIGIN})
                with urlopen(req_ok) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), helper.DEFAULT_BOARD_ORIGIN)
                    health = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(health["ok"])
                    token = health["token"]
                    self.assertTrue(len(token) >= 16)

                # 4. POST /apply-action WITHOUT token -> 403
                req_no_tok = Request(
                    f"{base}/apply-action",
                    data=json.dumps({"action": "align_local", "kind": "skill", "id": "demo-s", "confirmed": True}).encode(),
                    headers={"Content-Type": "application/json", "X-Agent-Sync-Confirm": "1"},
                    method="POST",
                )
                with self.assertRaises(HTTPError) as ctx2:
                    urlopen(req_no_tok)
                self.assertEqual(ctx2.exception.code, 403)

                # 5. POST /apply-action WITH valid token + confirm -> 200 and aligns skill!
                req_good = Request(
                    f"{base}/apply-action",
                    data=json.dumps({"action": "align_local", "kind": "skill", "id": "demo-s", "confirmed": True}).encode(),
                    headers={
                        "Content-Type": "application/json",
                        "X-Agent-Sync-Confirm": "1",
                        "X-Agent-Sync-Token": token,
                    },
                    method="POST",
                )
                with urlopen(req_good) as resp:
                    self.assertEqual(resp.status, 200)
                    out = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(out["ok"])
                    self.assertTrue((home / ".cursor/skills/demo-s/SKILL.md").is_file())

                # 6. Scope toggle endpoint works with token
                req_scope = Request(
                    f"{base}/config/skill-scope",
                    data=json.dumps({"skill": "demo-s", "scope": "local_only"}).encode(),
                    headers={
                        "Content-Type": "application/json",
                        "X-Agent-Sync-Confirm": "1",
                        "X-Agent-Sync-Token": token,
                    },
                    method="POST",
                )
                with urlopen(req_scope) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("demo-s", helper.load_config(home)["local_only_skills"])
            finally:
                server.shutdown()
                server.server_close()

    def test_install_and_uninstall_lifecycle_in_sandbox(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            self._write(home / ".claude/CLAUDE.md", "# My Rules\n\n- Keep it simple\n")
            res = install_helper.install_helper(
                home=home,
                base_url="https://sync.example.com",
                skip_launchctl=True,
            )
            self.assertTrue(res["ok"])
            self.assertTrue((home / ".agent-sync/bin/agent_sync_helper.py").is_file())
            self.assertTrue((home / ".agent-sync/web/index.html").is_file())
            cfg = helper.load_config(home)
            self.assertIn("https://sync.example.com", cfg["allowed_origins"])

            # Create a dummy backup to ensure uninstall preserves backups & user files
            self._write(home / ".agent-sync/backups/keep.txt", "safe")
            ures = uninstall_helper.uninstall_helper(home=home, skip_launchctl=True)
            self.assertTrue(ures["ok"])
            self.assertFalse((home / ".agent-sync/bin").exists())
            self.assertTrue((home / ".agent-sync/backups/keep.txt").is_file())
            self.assertTrue((home / ".claude/CLAUDE.md").is_file())

    def test_reinstall_cleans_stale_files_and_preserves_cross_device_connection(self) -> None:
        """Reinstalling over V1 legacy plist or V2 GitHub config cleans stale files and keeps remote peer connected."""
        import plistlib

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bare = root / "remote.git"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(bare)], check=True, capture_output=True)

            # Seed main + sync-ledger with a remote peer device
            seed = root / "seed"
            subprocess.run(["git", "clone", str(bare), str(seed)], check=True, capture_output=True)
            self._write(seed / "README.md", "# Sync\n")
            subprocess.run(["git", "add", "."], cwd=seed, check=True)
            subprocess.run(
                ["git", "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "init"],
                cwd=seed,
                check=True,
                capture_output=True,
            )
            subprocess.run(["git", "push", "-u", "origin", "main"], cwd=seed, check=True, capture_output=True)
            subprocess.run(["git", "checkout", "--orphan", "sync-ledger"], cwd=seed, check=True, capture_output=True)
            subprocess.run(["git", "rm", "-rf", "."], cwd=seed, check=True, capture_output=True)
            peer = {
                "schema_version": "2.0",
                "device": {"id": "remote-office-mac", "display_name": "Office Mac", "platform": "macOS"},
                "clients": [{"id": "claude_code", "name": "Claude Code", "installed": True, "rules_status": "synced"}],
                "skills": [],
                "automations": [],
            }
            self._write(seed / "devices/remote-office-mac.json", json.dumps(peer))
            subprocess.run(["git", "add", "devices/remote-office-mac.json"], cwd=seed, check=True)
            subprocess.run(
                ["git", "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-m", "peer"],
                cwd=seed,
                check=True,
                capture_output=True,
            )
            subprocess.run(["git", "push", "origin", "HEAD:refs/heads/sync-ledger"], cwd=seed, check=True, capture_output=True)

            # Simulate a machine running legacy V1 LaunchAgent with `--repo-dir` + legacy device.json + obsolete plist
            home = root / "home"
            legacy_repo = home / "my-sync-repo"
            subprocess.run(["git", "clone", str(bare), str(legacy_repo)], check=True, capture_output=True)
            subprocess.run(["git", "fetch", "origin", "refs/heads/sync-ledger:refs/remotes/origin/sync-ledger"], cwd=legacy_repo, check=True, capture_output=True)
            subprocess.run(["git", "remote", "set-url", "origin", "https://github.com/alice/my-sync-repo.git"], cwd=legacy_repo, check=True)

            legacy_state = home / ".local/state/old-sync"
            self._write(legacy_state / "device.json", json.dumps({"id": "home-laptop", "display_name": "Home Laptop"}))

            la_dir = home / "Library/LaunchAgents"
            la_dir.mkdir(parents=True, exist_ok=True)
            with (la_dir / "com.agentsync.helper.plist").open("wb") as fh:
                plistlib.dump(
                    {
                        "Label": "com.agentsync.helper",
                        "ProgramArguments": ["python3", "/old/agent_sync_helper.py", "--serve", "--port", "4392", "--repo-dir", str(legacy_repo)],
                        "StandardOutPath": str(legacy_state / "helper.log"),
                    },
                    fh,
                )
            with (la_dir / "com.legacy.agentsync.plist").open("wb") as fh:
                plistlib.dump(
                    {
                        "Label": "com.legacy.agentsync",
                        "ProgramArguments": ["python3", "/old/agent_sync_helper.py", "--serve"],
                    },
                    fh,
                )

            # Also seed stale files in bin/ and web/
            self._write(home / ".agent-sync/bin/obsolete_old.py", "# old\n")
            self._write(home / ".agent-sync/bin/__pycache__/stale.pyc", "bad")
            self._write(home / ".agent-sync/web/legacy_bundle.js", "old")

            # Run idempotent reinstall/upgrade against the simulated macOS LaunchAgent layout
            with mock.patch.object(install_helper.sys, "platform", "darwin"):
                res = install_helper.install_helper(home=home, base_url="https://agentsync.vip", skip_launchctl=True)
            self.assertTrue(res["ok"])
            self.assertTrue(res["upgraded"])
            self.assertEqual(res["mode"], "github")
            self.assertEqual(res["github_repo"], "alice/my-sync-repo")
            self.assertEqual(res["migrated_legacy_repo"], "alice/my-sync-repo")
            self.assertEqual(res["device"]["id"], "home-laptop")
            self.assertEqual(res["device"]["display_name"], "Home Laptop")
            self.assertIn("Office Mac", res["connected_peers"])

            # Verify stale files & obsolete plist cleaned up
            self.assertFalse((home / ".agent-sync/bin/obsolete_old.py").exists())
            self.assertFalse((home / ".agent-sync/bin/__pycache__/stale.pyc").exists())
            self.assertFalse((home / ".agent-sync/web/legacy_bundle.js").exists())
            self.assertFalse((la_dir / "com.legacy.agentsync.plist").exists())

            # Second V2 reinstall preserves user overrides (`local_only_skills`) & remote connection
            cfg = helper.load_config(home)
            cfg["local_only_skills"] = ["my-private-tool"]
            helper.save_config(home, cfg)
            res2 = install_helper.install_helper(home=home, base_url="https://agentsync.vip", skip_launchctl=True)
            self.assertTrue(res2["upgraded"])
            self.assertEqual(res2["mode"], "github")
            self.assertEqual(res2["github_repo"], "alice/my-sync-repo")
            self.assertIn("Office Mac", res2["connected_peers"])
            self.assertEqual(helper.load_config(home)["local_only_skills"], ["my-private-tool"])

    def test_batch_git_skill_hash_cache_invalidates_on_new_commit_and_skips_binary_regex(self) -> None:
        """Batch origin_skill_hash matches local hash, refreshes on new commit, and skips binary files in content_signals."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            for args in (
                ["git", "init", "-b", "main"],
                ["git", "config", "user.name", "Test"],
                ["git", "config", "user.email", "test@example.com"],
            ):
                self.assertEqual(helper.run_cmd(args, cwd=repo).returncode, 0)
            self._write(repo / "skills/alpha/SKILL.md", "---\nname: alpha\ndescription: v1\n---\n")
            (repo / "skills/alpha/logo.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00internal.corp.local")
            self.assertEqual(helper.run_cmd(["git", "add", "."], cwd=repo).returncode, 0)
            self.assertEqual(helper.run_cmd(["git", "commit", "-m", "v1"], cwd=repo).returncode, 0)

            h1 = helper.origin_skill_hash(repo, "alpha", ref="HEAD")
            local_h1, _ = helper.skill_hash_and_mtime(repo / "skills/alpha")
            self.assertEqual(h1, local_h1)

            # Binary PNG must not trigger internal_network false positive in content_signals
            pairs = helper.read_skill_dir_files(repo / "skills/alpha")
            sigs = helper.content_signals(pairs)
            self.assertEqual(sigs, ())

            # Updating the skill commit must produce a new hash without stale cache
            self._write(repo / "skills/alpha/SKILL.md", "---\nname: alpha\ndescription: v2\n---\n")
            self.assertEqual(helper.run_cmd(["git", "add", "."], cwd=repo).returncode, 0)
            self.assertEqual(helper.run_cmd(["git", "commit", "-m", "v2"], cwd=repo).returncode, 0)
            h2 = helper.origin_skill_hash(repo, "alpha", ref="HEAD")
            local_h2, _ = helper.skill_hash_and_mtime(repo / "skills/alpha")
            self.assertEqual(h2, local_h2)
            self.assertNotEqual(h1, h2)

    def test_transient_git_failures_do_not_poison_immutable_caches(self) -> None:
        """Transient ls-tree / cat-file / log failures must not poison SHA caches across scans."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            for args in (
                ["git", "init", "-b", "main"],
                ["git", "config", "user.name", "Test"],
                ["git", "config", "user.email", "test@example.com"],
            ):
                self.assertEqual(helper.run_cmd(args, cwd=repo).returncode, 0)
            self._write(repo / "skills/alpha/SKILL.md", "---\nname: alpha\ndescription: v1\n---\n")
            self._write(repo / "skills/beta/SKILL.md", "---\nname: beta\ndescription: v1\n---\n")
            self.assertEqual(helper.run_cmd(["git", "add", "."], cwd=repo).returncode, 0)
            self.assertEqual(helper.run_cmd(["git", "commit", "-m", "v1"], cwd=repo).returncode, 0)

            # Prepare a sync-ledger ref with one peer device snapshot
            self.assertEqual(helper.run_cmd(["git", "checkout", "--orphan", "sync-ledger"], cwd=repo).returncode, 0)
            self.assertEqual(helper.run_cmd(["git", "rm", "-rf", "."], cwd=repo).returncode, 0)
            self._write(
                repo / "devices/peer-mac.json",
                json.dumps({"device": {"id": "peer-mac", "display_name": "Peer Mac"}, "skills": []}),
            )
            self.assertEqual(helper.run_cmd(["git", "add", "."], cwd=repo).returncode, 0)
            self.assertEqual(helper.run_cmd(["git", "commit", "-m", "ledger"], cwd=repo).returncode, 0)
            ledger_sha = helper.run_cmd(["git", "rev-parse", "HEAD"], cwd=repo).stdout.strip()
            self.assertEqual(helper.run_cmd(["git", "update-ref", "refs/remotes/origin/sync-ledger", ledger_sha], cwd=repo).returncode, 0)
            self.assertEqual(helper.run_cmd(["git", "checkout", "main"], cwd=repo).returncode, 0)

            expected_alpha, _ = helper.skill_hash_and_mtime(repo / "skills/alpha")
            expected_beta, _ = helper.skill_hash_and_mtime(repo / "skills/beta")

            # 1) _origin_skill_hashes_for_ref: transient empty _git_cat_blobs memoizes only within one scan
            with mock.patch.object(helper, "_git_cat_blobs", return_value={}) as cat_mock:
                with helper._git_ref_snapshot(repo):
                    self.assertEqual(helper._origin_skill_hashes_for_ref(repo, "HEAD"), {})
                    self.assertEqual(helper._origin_skill_hashes_for_ref(repo, "HEAD"), {})
                    self.assertEqual(cat_mock.call_count, 1)
            # Next scan retries and heals permanently
            healed = helper._origin_skill_hashes_for_ref(repo, "HEAD")
            self.assertEqual(healed, {"alpha": expected_alpha, "beta": expected_beta})

            # 2) read_remote_ledger_devices: transient missing blob does not poison cache
            with mock.patch.object(helper, "_git_cat_blobs", return_value={}):
                self.assertEqual(helper.read_remote_ledger_devices(repo, "local-mac"), [])
            peers = helper.read_remote_ledger_devices(repo, "local-mac")
            self.assertEqual([p["device"]["id"] for p in peers], ["peer-mac"])

            # 3) _origin_skill_hashes_for_ref: transient ls-tree failure does not poison cache
            real_run_cmd = helper.run_cmd
            commit_sha = helper.run_cmd(["git", "rev-parse", "HEAD"], cwd=repo).stdout.strip()
            helper._git_skill_hashes_cache.pop((helper._git_repo_key(repo), commit_sha), None)

            def fail_ls_tree(args, *a, **kw):
                if "ls-tree" in args:
                    return subprocess.CompletedProcess(args=args, returncode=128, stdout="", stderr="transient error")
                return real_run_cmd(args, *a, **kw)

            with mock.patch.object(helper, "run_cmd", side_effect=fail_ls_tree):
                self.assertEqual(helper._origin_skill_hashes_for_ref(repo, "HEAD"), {})
            self.assertEqual(
                helper._origin_skill_hashes_for_ref(repo, "HEAD"),
                {"alpha": expected_alpha, "beta": expected_beta},
            )

            # 4) git_last_commit_iso: transient git log failure does not poison cache
            helper._git_commit_iso_cache.pop((helper._git_repo_key(repo), commit_sha, "skills/alpha"), None)

            def fail_git_log(args, *a, **kw):
                if "log" in args:
                    return subprocess.CompletedProcess(args=args, returncode=128, stdout="", stderr="transient error")
                return real_run_cmd(args, *a, **kw)

            with mock.patch.object(helper, "run_cmd", side_effect=fail_git_log):
                self.assertIsNone(helper.git_last_commit_iso(repo, "skills/alpha", ref="HEAD"))
            self.assertIsNotNone(helper.git_last_commit_iso(repo, "skills/alpha", ref="HEAD"))


if __name__ == "__main__":
    unittest.main()
