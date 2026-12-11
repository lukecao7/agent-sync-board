#!/usr/bin/env python3
"""Compatibility facade delegating local scanning and sync to `helper/agent_sync_helper.py`."""
from __future__ import annotations

from pathlib import Path
import sys

HELPER_DIR = Path(__file__).resolve().parent / "helper"
if str(HELPER_DIR) not in sys.path:
    sys.path.insert(0, str(HELPER_DIR))

from agent_sync_helper import (  # noqa: E402, F401
    CLIENT_ADAPTERS,
    RULE_MARKER_END,
    RULE_MARKER_START,
    bind_github_repo,
    build_board_state,
    build_synced_rule_content,
    classify_skill_category,
    classify_skill_sensitivity,
    collect_automations,
    collect_device_snapshot,
    execute_action,
    get_item_detail,
    is_allowed_origin,
    is_rule_target_synced,
    parse_global_rule_digest,
    preview_action_plan,
    publish_snapshot_to_ledger,
    run_secret_guard,
    scan_content_for_secrets,
    set_skill_scope,
    skill_hash_and_mtime,
)
