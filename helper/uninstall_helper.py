#!/usr/bin/env python3
"""Clean one-command uninstaller for Agent Sync Helper (macOS & Windows Preview).

Safely stops and removes the background LaunchAgent / Windows Startup launcher and helper
scripts while preserving all AI client configurations and `~/.agent-sync/backups/`.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener

LABEL = "com.agentsync.helper"
DEFAULT_PORT = 4392


def _windows_startup_vbs_path(home: Path) -> Path:
    try:
        same_home = home.resolve() == Path.home().resolve()
    except OSError:
        same_home = False
    if same_home and os.environ.get("APPDATA"):
        appdata = Path(os.environ["APPDATA"])
    else:
        appdata = home / "AppData/Roaming"
    return appdata / "Microsoft/Windows/Start Menu/Programs/Startup/AgentSyncHelper.vbs"


def _stop_windows_helper(home_path: Path, port: int) -> None:
    cfg_file = home_path / ".agent-sync/config.json"
    token = ""
    if cfg_file.is_file():
        try:
            token = str(json.loads(cfg_file.read_text(encoding="utf-8")).get("helper_token") or "")
        except (OSError, json.JSONDecodeError):
            token = ""
    if token:
        try:
            req = Request(
                f"http://127.0.0.1:{port}/shutdown",
                data=b"{}",
                headers={
                    "Content-Type": "application/json",
                    "X-Agent-Sync-Token": token,
                    "X-Agent-Sync-Confirm": "1",
                },
                method="POST",
            )
            with build_opener(ProxyHandler({})).open(req, timeout=2.0):
                pass
        except (OSError, URLError, ValueError):
            pass

    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        with socket.socket() as sock:
            sock.settimeout(0.25)
            if sock.connect_ex(("127.0.0.1", port)) != 0:
                return
        time.sleep(0.15)

    pid_file = home_path / ".agent-sync/logs/helper.pid"
    if pid_file.is_file():
        try:
            pid_text = pid_file.read_text(encoding="utf-8", errors="ignore").strip()
            if pid_text.isdigit() and int(pid_text) != os.getpid():
                subprocess.run(
                    ["taskkill", "/PID", pid_text, "/T", "/F"],
                    capture_output=True,
                    text=True,
                    timeout=5.0,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
        except Exception:
            pass
    time.sleep(0.35)


def uninstall_helper(
    *,
    home: Path | None = None,
    port: int = DEFAULT_PORT,
    purge_config: bool = False,
    skip_launchctl: bool = False,
) -> dict:
    home_path = (home or Path.home()).expanduser()
    plist_path = home_path / "Library/LaunchAgents" / f"{LABEL}.plist"
    win_vbs_path = _windows_startup_vbs_path(home_path)
    removed: list[str] = []

    if not skip_launchctl and sys.platform == "darwin":
        uid = os.getuid()
        domain = f"gui/{uid}"
        subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True, text=True)
        if plist_path.exists():
            subprocess.run(["launchctl", "unload", str(plist_path)], capture_output=True, text=True)
    elif not skip_launchctl and sys.platform == "win32":
        _stop_windows_helper(home_path, port)

    if plist_path.exists():
        plist_path.unlink()
        removed.append(str(plist_path))

    if win_vbs_path.exists():
        win_vbs_path.unlink()
        removed.append(str(win_vbs_path))

    sync_root = home_path / ".agent-sync"
    for sub in ("bin", "web", "logs"):
        p = sync_root / sub
        if p.exists():
            for attempt in range(5):
                try:
                    shutil.rmtree(p)
                    removed.append(str(p))
                    break
                except PermissionError:
                    if attempt == 4:
                        raise
                    time.sleep(0.25)

    if purge_config:
        for fname in ("config.json", "ledger_state.json", "usage-cache.json"):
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
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = argparse.ArgumentParser(description="Uninstall Agent Sync local helper cleanly.")
    parser.add_argument("--port", type=int, default=int(os.environ.get("AGENT_SYNC_HELPER_PORT", str(DEFAULT_PORT))))
    parser.add_argument("--purge-config", action="store_true", help="Also remove ~/.agent-sync/config.json.")
    parser.add_argument("--skip-launchctl", action="store_true")
    args = parser.parse_args()
    res = uninstall_helper(port=args.port, purge_config=args.purge_config, skip_launchctl=args.skip_launchctl)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
