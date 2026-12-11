#!/usr/bin/env python3
"""Clean one-command uninstaller for Agent Sync Helper (macOS).

Safely stops and removes the background LaunchAgent and helper scripts while
preserving all AI client configurations and `~/.agent-sync/backups/`.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

LABEL = "com.agentsync.helper"


def uninstall_helper(*, home: Path | None = None, purge_config: bool = False, skip_launchctl: bool = False) -> dict:
    home_path = (home or Path.home()).expanduser()
    plist_path = home_path / "Library/LaunchAgents" / f"{LABEL}.plist"
    removed: list[str] = []

    if not skip_launchctl and sys.platform == "darwin":
        uid = os.getuid()
        domain = f"gui/{uid}"
        subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True, text=True)
        if plist_path.exists():
            subprocess.run(["launchctl", "unload", str(plist_path)], capture_output=True, text=True)

    if plist_path.exists():
        plist_path.unlink()
        removed.append(str(plist_path))

    sync_root = home_path / ".agent-sync"
    for sub in ("bin", "web", "logs"):
        p = sync_root / sub
        if p.exists():
            shutil.rmtree(p)
            removed.append(str(p))

    if purge_config:
        for fname in ("config.json", "ledger_state.json"):
            f = sync_root / fname
            if f.exists():
                f.unlink()
                removed.append(str(f))

    return {
        "ok": True,
        "removed": removed,
        "preserved_note": "所有 AI 客户端原有 Skills、规则文件与 ~/.agent-sync/backups/ 备份均已完整保留。",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Uninstall Agent Sync local helper cleanly.")
    parser.add_argument("--purge-config", action="store_true", help="Also remove ~/.agent-sync/config.json.")
    parser.add_argument("--skip-launchctl", action="store_true")
    args = parser.parse_args()
    res = uninstall_helper(purge_config=args.purge_config, skip_launchctl=args.skip_launchctl)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
