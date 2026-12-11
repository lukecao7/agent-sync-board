#!/usr/bin/env python3
"""Standalone one-step installer for Agent Sync Helper (macOS).

Works in two ways:
1. Piped directly from the board website (no Git, no GitHub, no VPN needed):
   curl -fsSL https://agentsync.vip/install/install.py | python3 - --base-url https://agentsync.vip
2. Executed directly from a cloned local repository:
   python3 helper/install_helper.py
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener, urlopen

LABEL = "com.agentsync.helper"
DEFAULT_PORT = 4392
DEFAULT_BASE_URL = "https://agentsync.vip"
WEB_ASSETS = ("index.html", "styles.css", "app.js", "favicon.svg")


def _download_bytes(url: str, timeout: float = 20.0) -> bytes:
    req = Request(url, headers={"User-Agent": "agent-sync-installer/2.0"})
    with urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status} downloading {url}")
        return resp.read()


def _resolve_local_source_root() -> Path | None:
    try:
        script_file = Path(__file__).resolve()
        if script_file.is_file() and (script_file.parent / "agent_sync_helper.py").is_file():
            return script_file.parent.parent
    except Exception:
        pass
    return None


def _install_files(*, home: Path, base_url: str, local_root: Path | None) -> tuple[Path, Path]:
    sync_root = home / ".agent-sync"
    bin_dir = sync_root / "bin"
    web_dir = sync_root / "web"
    bin_dir.mkdir(parents=True, exist_ok=True)
    web_dir.mkdir(parents=True, exist_ok=True)

    helper_dst = bin_dir / "agent_sync_helper.py"
    uninstall_dst = bin_dir / "uninstall_helper.py"

    if local_root and (local_root / "helper/agent_sync_helper.py").is_file():
        shutil.copy2(local_root / "helper/agent_sync_helper.py", helper_dst)
        if (local_root / "helper/uninstall_helper.py").is_file():
            shutil.copy2(local_root / "helper/uninstall_helper.py", uninstall_dst)
        pub_src = local_root / "public"
        if not (pub_src / "index.html").is_file():
            pub_src = local_root / "cloud/public"
        for asset in WEB_ASSETS:
            if (pub_src / asset).is_file():
                shutil.copy2(pub_src / asset, web_dir / asset)
    else:
        origin = base_url.rstrip("/")
        helper_dst.write_bytes(_download_bytes(f"{origin}/install/agent_sync_helper.py"))
        try:
            uninstall_dst.write_bytes(_download_bytes(f"{origin}/install/uninstall.py"))
        except Exception:
            pass
        for asset in WEB_ASSETS:
            (web_dir / asset).write_bytes(_download_bytes(f"{origin}/{asset}"))

    os.chmod(helper_dst, 0o755)
    if uninstall_dst.is_file():
        os.chmod(uninstall_dst, 0o755)
    return helper_dst, web_dir


def _update_config(home: Path, base_url: str, device_id: str | None, display_name: str | None) -> dict:
    bin_dir = home / ".agent-sync/bin"
    if str(bin_dir) not in sys.path:
        sys.path.insert(0, str(bin_dir))
    import agent_sync_helper as helper  # noqa: E402

    cfg = helper.load_config(home)
    origin = base_url.rstrip("/")
    if origin.startswith(("http://", "https://")):
        cfg["board_origin"] = origin
        allowed = list(cfg.get("allowed_origins") or [])
        if origin not in allowed:
            allowed.append(origin)
        cfg["allowed_origins"] = allowed
    if device_id:
        cfg["device_id"] = helper.slugify_id(device_id)
    if display_name:
        cfg["display_name"] = display_name.strip()
    helper.save_config(home, cfg)
    return cfg


def install_helper(
    *,
    port: int = DEFAULT_PORT,
    base_url: str = DEFAULT_BASE_URL,
    device_id: str | None = None,
    display_name: str | None = None,
    home: Path | None = None,
    skip_launchctl: bool = False,
) -> dict:
    if sys.platform != "darwin" and not skip_launchctl:
        raise RuntimeError(
            "Agent Sync V1 开机自启安装程序当前仅支持 macOS。"
            "Windows / Linux 用户请使用 `python3 ~/.agent-sync/bin/agent_sync_helper.py --serve` 前台运行，或在看板反馈中留言催更。"
        )

    home_path = (home or Path.home()).expanduser()
    local_root = _resolve_local_source_root()
    helper_script, web_dir = _install_files(home=home_path, base_url=base_url, local_root=local_root)
    cfg = _update_config(home_path, base_url, device_id, display_name)

    state_dir = home_path / ".agent-sync/logs"
    state_dir.mkdir(parents=True, exist_ok=True)
    log_path = state_dir / "helper.log"
    err_path = state_dir / "helper.err.log"

    plist_path = home_path / "Library/LaunchAgents" / f"{LABEL}.plist"
    health = None

    if not skip_launchctl:
        plist_path.parent.mkdir(parents=True, exist_ok=True)
        path_env = ":".join(
            [
                str(home_path / ".local/bin"),
                "/opt/homebrew/bin",
                "/usr/local/bin",
                "/usr/bin",
                "/bin",
                "/usr/sbin",
                "/sbin",
            ]
        )
        plist_data = {
            "Label": LABEL,
            "ProgramArguments": [
                sys.executable,
                str(helper_script),
                "--serve",
                "--port",
                str(port),
            ],
            "EnvironmentVariables": {
                "PATH": path_env,
                "PYTHONUNBUFFERED": "1",
            },
            "RunAtLoad": True,
            "KeepAlive": True,
            "StandardOutPath": str(log_path),
            "StandardErrorPath": str(err_path),
        }
        with plist_path.open("wb") as fh:
            plistlib.dump(plist_data, fh)

        uid = os.getuid()
        domain = f"gui/{uid}"
        subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True, text=True)
        boot = subprocess.run(["launchctl", "bootstrap", domain, str(plist_path)], capture_output=True, text=True)
        if boot.returncode != 0:
            subprocess.run(["launchctl", "unload", str(plist_path)], capture_output=True, text=True)
            load_res = subprocess.run(["launchctl", "load", "-w", str(plist_path)], capture_output=True, text=True)
            if load_res.returncode != 0:
                raise RuntimeError(f"launchctl failed: {(boot.stderr or load_res.stderr).strip()}")

        local_opener = build_opener(ProxyHandler({}))
        for _ in range(24):
            time.sleep(0.25)
            try:
                with local_opener.open(f"http://127.0.0.1:{port}/health", timeout=1.5) as resp:
                    if resp.status == 200:
                        health = json.loads(resp.read().decode("utf-8"))
                        break
            except (URLError, OSError, json.JSONDecodeError):
                continue

        if not health or not health.get("ok"):
            err_tail = err_path.read_text(encoding="utf-8", errors="replace")[-600:] if err_path.is_file() else ""
            raise RuntimeError(f"本机助手未能在 127.0.0.1:{port} 启动。stderr={err_tail}")

    import agent_sync_helper as helper  # noqa: E402

    snap = helper.collect_device_snapshot(home=home_path)
    return {
        "ok": True,
        "local_url": f"http://127.0.0.1:{port}",
        "mode": snap["meta"]["mode"],
        "device": {
            "id": cfg["device_id"],
            "display_name": cfg["display_name"],
            "platform": cfg["platform"],
        },
        "detected_clients": [c["name"] for c in snap["clients"]],
        "skills_count": len(snap["skills"]),
        "local_only_skills_count": sum(1 for s in snap["skills"] if s.get("scope") == "local_only"),
        "web_ui_dir": str(web_dir),
        "uninstall_command": "python3 ~/.agent-sync/bin/uninstall_helper.py",
        "health_ok": bool(health and health.get("ok")) if not skip_launchctl else None,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Install and start Agent Sync local helper.")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--device-id", default=None)
    parser.add_argument("--display-name", default=None)
    parser.add_argument("--skip-launchctl", action="store_true", help="Copy files & config without registering LaunchAgent.")
    args = parser.parse_args()
    try:
        res = install_helper(
            port=args.port,
            base_url=args.base_url,
            device_id=args.device_id,
            display_name=args.display_name,
            skip_launchctl=args.skip_launchctl,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
