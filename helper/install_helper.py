#!/usr/bin/env python3
"""Standalone idempotent installer & upgrader for Agent Sync Helper (macOS & Windows Preview).

Works in two ways:
1. Piped directly from the board website (no Git, no GitHub, no VPN needed):
   macOS:   curl -fsSL https://agentsync.vip/install/install.py | python3 - --base-url https://agentsync.vip
   Windows: irm https://agentsync.vip/install/install.py | python - --base-url https://agentsync.vip
2. Executed directly from a cloned local repository:
   python3 helper/install_helper.py

Upgrade / Reinstall guarantees:
- Atomically stages and replaces `~/.agent-sync/bin/` and `~/.agent-sync/web/`
  (cleaning stale bytecode caches and obsolete assets).
- Automatically stops obsolete Agent Sync LaunchAgents / Windows Startup listeners on the target port.
- Preserves existing `~/.agent-sync/config.json` (Sync Folder / GitHub cross-device binding,
  device identity, local-only overrides, custom clients) and migrates legacy V1
  LaunchAgent `--repo-dir` / `device.json` bindings seamlessly so remote peers stay connected.
"""
from __future__ import annotations

import argparse
import importlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener, urlopen

LABEL = "com.agentsync.helper"
DEFAULT_PORT = 4392
DEFAULT_BASE_URL = "https://agentsync.vip"
WEB_ASSETS = ("index.html", "styles.css", "app.js", "favicon.svg")
_DOWNLOAD_RETRY_DELAY = 0.35


def _fetch_with_opener(opener, req: Request, timeout: float) -> bytes:
    with opener.open(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status} downloading {req.full_url}")
        return resp.read()


def _download_via_curl(url: str, timeout: float) -> bytes:
    proc = subprocess.run(
        ["curl", "-fsSL", "--max-time", str(max(5, int(timeout))), url],
        capture_output=True,
        timeout=timeout + 5.0,
    )
    if proc.returncode != 0:
        err = (proc.stderr or b"").decode("utf-8", errors="replace").strip()
        raise RuntimeError(err or f"curl exited with {proc.returncode}")
    return proc.stdout


def _download_bytes(url: str, timeout: float = 15.0) -> bytes:
    """Download an installer asset, preferring a direct connection before falling back to proxies."""
    req = Request(url, headers={"User-Agent": "agent-sync-installer/2.0"})
    direct_opener = build_opener(ProxyHandler({}))
    direct_timeout = min(timeout, 12.0)
    last_exc: Exception | None = None

    # 1. Prefer direct connection (bypasses slow or unsupported SOCKS5 env/macOS system proxies).
    for attempt in range(2):
        try:
            return _fetch_with_opener(direct_opener, req, direct_timeout)
        except HTTPError as exc:
            if exc.code == 404:
                raise
            last_exc = exc
            if 400 <= exc.code < 500:
                break
        except (OSError, URLError, RuntimeError) as exc:
            last_exc = exc
        if attempt == 0 and _DOWNLOAD_RETRY_DELAY > 0:
            time.sleep(_DOWNLOAD_RETRY_DELAY)

    # 2. Fall back to default opener (supports corporate HTTP/HTTPS proxies when direct access is blocked).
    try:
        with urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                raise RuntimeError(f"HTTP {resp.status} downloading {url}")
            return resp.read()
    except HTTPError as exc:
        if exc.code == 404:
            raise
        last_exc = exc
    except (OSError, URLError, RuntimeError) as exc:
        last_exc = exc

    # 3. Fall back to system curl (supports SOCKS5 proxies that stdlib urllib cannot open).
    try:
        return _download_via_curl(url, max(timeout, 20.0))
    except (OSError, subprocess.SubprocessError, RuntimeError) as exc:
        last_exc = exc

    raise RuntimeError(f"下载 {url} 失败（已尝试直连与代理）：{last_exc}") from last_exc


def _resolve_local_source_root() -> Path | None:
    try:
        script_file = Path(__file__).resolve()
        if script_file.is_file() and (script_file.parent / "agent_sync_helper.py").is_file():
            return script_file.parent.parent
    except Exception:
        pass
    return None


def _extract_github_slug(repo_dir: Path) -> str | None:
    try:
        proc = subprocess.run(
            ["git", "remote", "get-url", "origin"],
            cwd=str(repo_dir),
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        if proc.returncode != 0:
            return None
        url = proc.stdout.strip()
        m = re.search(r"github\.com[:/]([^/]+/[^/.]+?)(?:\.git)?$", url)
        return m.group(1) if m else None
    except Exception:
        return None


def _inspect_existing_launchagents(home: Path) -> dict:
    """Detect existing or legacy Agent Sync LaunchAgents to migrate repo binding & clean obsolete plists."""
    la_dir = home / "Library/LaunchAgents"
    info: dict = {
        "found_existing": False,
        "legacy_repo_dir": None,
        "legacy_github_repo": None,
        "legacy_device_id": None,
        "legacy_display_name": None,
        "obsolete_plists": [],
    }
    if not la_dir.is_dir():
        return info

    for plist_path in sorted(la_dir.glob("*.plist")):
        try:
            with plist_path.open("rb") as fh:
                pl = plistlib.load(fh)
        except Exception:
            continue
        label = str(pl.get("Label") or plist_path.stem)
        args = [str(a) for a in (pl.get("ProgramArguments") or [])]
        is_agent_sync_helper = label == LABEL or any("agent_sync_helper.py" in a for a in args)
        if not is_agent_sync_helper:
            continue

        info["found_existing"] = True
        if label != LABEL:
            info["obsolete_plists"].append((label, plist_path))

        # Recover legacy `--repo-dir <path>` binding if present
        if not info["legacy_repo_dir"]:
            for idx, arg in enumerate(args):
                if arg == "--repo-dir" and idx + 1 < len(args):
                    cand = Path(args[idx + 1]).expanduser()
                    if (cand / ".git").exists():
                        info["legacy_repo_dir"] = str(cand)
                        info["legacy_github_repo"] = _extract_github_slug(cand)
                        break

        # Recover legacy device identity from state dir next to old log file if available
        if not info["legacy_device_id"]:
            for log_key in ("StandardOutPath", "StandardErrorPath"):
                raw_log = pl.get(log_key)
                if not raw_log:
                    continue
                dev_json = Path(str(raw_log)).expanduser().parent / "device.json"
                if dev_json.is_file():
                    try:
                        dev_data = json.loads(dev_json.read_text(encoding="utf-8"))
                        if dev_data.get("id"):
                            info["legacy_device_id"] = str(dev_data["id"])
                        if dev_data.get("display_name"):
                            info["legacy_display_name"] = str(dev_data["display_name"])
                        break
                    except (OSError, json.JSONDecodeError):
                        pass

    return info


def _install_files(*, home: Path, base_url: str, local_root: Path | None) -> tuple[Path, Path, bool]:
    """Atomically stage and replace `~/.agent-sync/bin` and `~/.agent-sync/web`, clearing stale artifacts."""
    sync_root = home / ".agent-sync"
    bin_dir = sync_root / "bin"
    web_dir = sync_root / "web"
    sync_root.mkdir(parents=True, exist_ok=True)
    had_prev = (bin_dir / "agent_sync_helper.py").is_file()

    with tempfile.TemporaryDirectory(prefix=".agent-sync-stage-", dir=str(sync_root)) as tmp:
        stage = Path(tmp)
        stage_bin = stage / "bin"
        stage_web = stage / "web"
        stage_bin.mkdir(parents=True, exist_ok=True)
        stage_web.mkdir(parents=True, exist_ok=True)

        helper_stage = stage_bin / "agent_sync_helper.py"
        uninstall_stage = stage_bin / "uninstall_helper.py"

        if local_root and (local_root / "helper/agent_sync_helper.py").is_file():
            shutil.copy2(local_root / "helper/agent_sync_helper.py", helper_stage)
            if (local_root / "helper/uninstall_helper.py").is_file():
                shutil.copy2(local_root / "helper/uninstall_helper.py", uninstall_stage)
            pub_src = local_root / "public"
            if not (pub_src / "index.html").is_file():
                pub_src = local_root / "cloud/public"
            for asset in WEB_ASSETS:
                if (pub_src / asset).is_file():
                    shutil.copy2(pub_src / asset, stage_web / asset)
        else:
            origin = base_url.rstrip("/")
            helper_stage.write_bytes(_download_bytes(f"{origin}/install/agent_sync_helper.py"))
            try:
                uninstall_stage.write_bytes(_download_bytes(f"{origin}/install/uninstall.py"))
            except Exception:
                pass
            for asset in WEB_ASSETS:
                (stage_web / asset).write_bytes(_download_bytes(f"{origin}/{asset}"))

        compile(helper_stage.read_bytes(), str(helper_stage), "exec")
        if not all((stage_web / asset).is_file() and (stage_web / asset).stat().st_size for asset in WEB_ASSETS):
            raise RuntimeError("看板资源下载不完整，已停止安装。")
        if sys.platform != "win32":
            os.chmod(helper_stage, 0o755)
            if uninstall_stage.is_file():
                os.chmod(uninstall_stage, 0o755)

        # Cleanly replace bin/ and web/ (removing old __pycache__ and stale files)
        for target_dir, staged_dir in ((bin_dir, stage_bin), (web_dir, stage_web)):
            if target_dir.exists():
                for attempt in range(5):
                    try:
                        shutil.rmtree(target_dir)
                        break
                    except PermissionError:
                        if attempt == 4:
                            raise
                        time.sleep(0.25)
            shutil.move(str(staged_dir), str(target_dir))

    return bin_dir / "agent_sync_helper.py", web_dir, had_prev


def _load_installed_helper(home: Path):
    bin_dir = str(home / ".agent-sync/bin")
    if bin_dir in sys.path:
        sys.path.remove(bin_dir)
    sys.path.insert(0, bin_dir)
    if "agent_sync_helper" in sys.modules:
        del sys.modules["agent_sync_helper"]
    return importlib.import_module("agent_sync_helper")


def _update_config(
    home: Path,
    base_url: str,
    device_id: str | None,
    display_name: str | None,
    legacy_info: dict,
) -> tuple[dict, str | None]:
    helper = _load_installed_helper(home)
    cfg_existed = helper.config_path(home).is_file()
    cfg = helper.load_config(home)

    origin = base_url.rstrip("/")
    if origin.startswith(("http://", "https://")):
        cfg["board_origin"] = origin
        allowed = list(cfg.get("allowed_origins") or [])
        if origin not in allowed:
            allowed.append(origin)
        cfg["allowed_origins"] = allowed

    # Preserve existing V2 config; migrate legacy V1 device identity & repo binding when upgrading
    migrated_repo: str | None = None
    if not cfg_existed:
        if not device_id and legacy_info.get("legacy_device_id"):
            cfg["device_id"] = legacy_info["legacy_device_id"]
        if not display_name and legacy_info.get("legacy_display_name"):
            cfg["display_name"] = legacy_info["legacy_display_name"]
            cfg["use_computer_name"] = False

    if not cfg.get("sync_repo_dir") and legacy_info.get("legacy_repo_dir"):
        cfg["mode"] = "github"
        cfg["sync_repo_dir"] = legacy_info["legacy_repo_dir"]
        if legacy_info.get("legacy_github_repo"):
            cfg["github_repo"] = legacy_info["legacy_github_repo"]
        migrated_repo = cfg.get("github_repo") or cfg["sync_repo_dir"]

    if device_id:
        cfg["device_id"] = helper.slugify_id(device_id)
    if display_name:
        cfg["display_name"] = display_name.strip()
        cfg["use_computer_name"] = False

    helper.save_config(home, cfg)
    return cfg, migrated_repo


def _clean_obsolete_plists(domain: str, obsolete_plists: list[tuple[str, Path]]) -> list[str]:
    cleaned: list[str] = []
    for old_label, old_plist in obsolete_plists:
        subprocess.run(["launchctl", "bootout", f"{domain}/{old_label}"], capture_output=True, text=True)
        subprocess.run(["launchctl", "unload", str(old_plist)], capture_output=True, text=True)
        try:
            old_plist.unlink(missing_ok=True)
            cleaned.append(str(old_plist))
        except OSError:
            pass
    return cleaned


def _stop_existing_daemons(home: Path, port: int, obsolete_plists: list[tuple[str, Path]]) -> list[str]:
    """Stop old LaunchAgents and any stray agent_sync_helper process occupying the port."""
    uid = os.getuid()
    domain = f"gui/{uid}"
    main_plist = home / "Library/LaunchAgents" / f"{LABEL}.plist"

    # Unload current & obsolete LaunchAgents before replacing files
    subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True, text=True)
    if main_plist.exists():
        subprocess.run(["launchctl", "unload", str(main_plist)], capture_output=True, text=True)

    cleaned = _clean_obsolete_plists(domain, obsolete_plists)

    # If a stray manual `agent_sync_helper.py` process is still listening on `port`, terminate it cleanly
    try:
        lsof = subprocess.run(
            ["lsof", "-nP", "-t", f"-iTCP:{port}", "-sTCP:LISTEN"],
            capture_output=True,
            text=True,
            timeout=3.0,
        )
        if lsof.returncode == 0 and lsof.stdout.strip():
            for pid_str in lsof.stdout.strip().splitlines():
                if not pid_str.isdigit():
                    continue
                pid = int(pid_str)
                if pid == os.getpid():
                    continue
                ps = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True, timeout=2.0)
                if "agent_sync_helper.py" in (ps.stdout or ""):
                    try:
                        os.kill(pid, signal.SIGTERM)
                    except OSError:
                        pass
    except Exception:
        pass

    time.sleep(0.35)
    return cleaned


def _terminal_install_command(base_url: str, port: int) -> str:
    origin = base_url.rstrip("/")
    port_arg = f" --port {port}" if port != DEFAULT_PORT else ""
    return f"curl -fsSL {origin}/install/install.py | python3 - --base-url {origin}{port_arg}"


def _launchagent_permission_error(base_url: str, port: int) -> RuntimeError:
    cmd = _terminal_install_command(base_url, port)
    return RuntimeError(
        "macOS 未允许当前工具管理开机启动项，原服务和配置保持不变。"
        "请在 Mac 的「终端」中运行下面这条命令（若代理导致超时，可在命令前加 `NO_PROXY='*' no_proxy='*'`），完成前请留在引导页。\n"
        f"{cmd}"
    )


def _build_plist_data(home_path: Path, port: int, helper_script: Path | None = None) -> dict:
    script = helper_script or (home_path / ".agent-sync/bin/agent_sync_helper.py")
    state_dir = home_path / ".agent-sync/logs"
    log_path = state_dir / "helper.log"
    err_path = state_dir / "helper.err.log"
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
    return {
        "Label": LABEL,
        "ProgramArguments": [
            sys.executable,
            str(script),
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


def _plist_matches(plist_path: Path, expected: dict) -> bool:
    """Return True when an existing LaunchAgent plist already runs the same helper configuration."""
    if not plist_path.is_file():
        return False
    try:
        with plist_path.open("rb") as fh:
            existing = plistlib.load(fh)
    except Exception:
        return False
    if not isinstance(existing, dict):
        return False
    for key in ("Label", "EnvironmentVariables", "RunAtLoad", "KeepAlive", "StandardOutPath", "StandardErrorPath"):
        if existing.get(key) != expected.get(key):
            return False
    cur_args = existing.get("ProgramArguments")
    exp_args = expected.get("ProgramArguments")
    if not (isinstance(cur_args, list) and isinstance(exp_args, list)):
        return False
    if len(cur_args) != len(exp_args) or cur_args[1:] != exp_args[1:]:
        return False
    cur_py, exp_py = str(cur_args[0]), str(exp_args[0])
    if cur_py == exp_py:
        return True
    try:
        if Path(cur_py).resolve() == Path(exp_py).resolve():
            return True
    except OSError:
        pass
    return os.path.isfile(cur_py) and os.access(cur_py, os.X_OK)


def _preflight(plist: Path, port: int, base_url: str, expected_plist: dict | None = None) -> bool:
    """Fail before replacing files or unloading the active helper, including in a sandboxed AI shell.

    Returns True when an existing LaunchAgent plist already matches `expected_plist`, so upgrades can
    restart the service in place via `launchctl kickstart -k` without rewriting protected plist files.
    """
    plist_unchanged = bool(expected_plist and _plist_matches(plist, expected_plist))
    if not plist_unchanged:
        try:
            plist.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=plist.parent, prefix=".agent-sync-check-", delete=False) as probe:
                probe.write(b"check")
                probe.flush()
                src_probe = Path(probe.name)
            dst_probe = plist.parent / f"{src_probe.name}.tmp"
            try:
                os.replace(src_probe, dst_probe)
            finally:
                src_probe.unlink(missing_ok=True)
                dst_probe.unlink(missing_ok=True)
            if plist.exists():
                with plist.open("r+b"):
                    pass
        except PermissionError as exc:
            raise _launchagent_permission_error(base_url, port) from exc
    with socket.socket() as sock:
        sock.settimeout(0.5)
        if sock.connect_ex(("127.0.0.1", port)) != 0:
            return plist_unchanged
    # Only replace a recognized Agent Sync service. Never shut down an unrelated port owner.
    try:
        with build_opener(ProxyHandler({})).open(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
            if json.load(resp).get("service") == "agent-sync-helper":
                return plist_unchanged
    except (OSError, URLError, ValueError, AttributeError):
        pass
    raise RuntimeError(f"本机端口 {port} 已被其他程序占用。请先释放端口，再重试安装。")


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


def _windows_pythonw() -> str:
    exe = Path(sys.executable)
    cand = exe.with_name("pythonw.exe")
    if cand.is_file():
        return str(cand)
    return str(exe)


def _build_windows_startup_vbs(python_exe: str, helper_script: Path, port: int) -> str:
    def _esc(val: str) -> str:
        return val.replace('"', '""')

    cmd = f'""{_esc(python_exe)}"" ""{_esc(str(helper_script))}"" --serve --port {int(port)}'
    return (
        "' Agent Sync Helper auto-start launcher (Windows Preview)\r\n"
        'Set WshShell = CreateObject("WScript.Shell")\r\n'
        f'WshShell.Run "{cmd}", 0, False\r\n'
    )


def _wait_port_free(port: int, timeout: float = 4.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket() as sock:
            sock.settimeout(0.3)
            if sock.connect_ex(("127.0.0.1", port)) != 0:
                return True
        time.sleep(0.15)
    return False


def _stop_windows_daemon(home: Path, port: int) -> None:
    cfg_file = home / ".agent-sync/config.json"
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
            if _wait_port_free(port, timeout=3.5):
                return
        except (OSError, URLError, ValueError):
            pass

    pid_file = home / ".agent-sync/logs/helper.pid"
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
    _wait_port_free(port, timeout=2.0)


def _start_windows_daemon(home: Path, helper_script: Path, port: int) -> None:
    logs_dir = home / ".agent-sync/logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    out_log = logs_dir / "helper.log"
    err_log = logs_dir / "helper.err.log"
    env = dict(os.environ)
    env["USERPROFILE"] = str(home)
    env["HOME"] = str(home)
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    flags = (
        getattr(subprocess, "DETACHED_PROCESS", 0)
        | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        | getattr(subprocess, "CREATE_NO_WINDOW", 0)
    )
    with out_log.open("ab") as out_fh, err_log.open("ab") as err_fh:
        subprocess.Popen(
            [_windows_pythonw(), str(helper_script), "--serve", "--port", str(port)],
            stdin=subprocess.DEVNULL,
            stdout=out_fh,
            stderr=err_fh,
            env=env,
            creationflags=flags,
            close_fds=True,
        )


def _preflight_port_only(port: int) -> None:
    with socket.socket() as sock:
        sock.settimeout(0.5)
        if sock.connect_ex(("127.0.0.1", port)) != 0:
            return
    try:
        with build_opener(ProxyHandler({})).open(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
            if json.load(resp).get("service") == "agent-sync-helper":
                return
    except (OSError, URLError, ValueError, AttributeError):
        pass
    raise RuntimeError(f"本机端口 {port} 已被其他程序占用。请先释放端口，再重试安装。")


def _verify_running(port: int, helper, cfg: dict, web_dir: Path, attempts: int = 28) -> dict:
    opener = build_opener(ProxyHandler({}))
    origin = f"http://127.0.0.1:{port}"
    reason = "未收到启动响应"
    for _ in range(attempts):
        try:
            with opener.open(origin + "/health", timeout=1.5) as resp:
                health = json.load(resp)
            if not (health.get("ok") and health.get("service") == "agent-sync-helper"
                    and health.get("helper_version") == helper.HELPER_VERSION
                    and health.get("device_id") == cfg["device_id"]):
                raise ValueError("端口仍由旧版服务占用")
            for name in WEB_ASSETS:
                path = "/" if name == "index.html" else "/" + name
                with opener.open(origin + path, timeout=2) as resp:
                    if resp.read() != (web_dir / name).read_bytes():
                        raise ValueError("本机看板文件与安装版本不一致")
            with opener.open(origin + "/board", timeout=15) as resp:
                if json.load(resp).get("local_device", {}).get("device", {}).get("id") != cfg["device_id"]:
                    raise ValueError("未能读取当前设备的看板数据")
            return health
        except (OSError, ValueError, URLError, AttributeError) as exc:
            reason = str(exc)
            time.sleep(0.25)
    shell_hint = "Windows PowerShell" if sys.platform == "win32" else "Mac 的「终端」"
    raise RuntimeError(f"本机助手未通过启动检查（{reason}）。请在 {shell_hint} 中重新运行安装命令。")


def install_helper(
    *,
    port: int = DEFAULT_PORT,
    base_url: str = DEFAULT_BASE_URL,
    device_id: str | None = None,
    display_name: str | None = None,
    home: Path | None = None,
    skip_launchctl: bool = False,
) -> dict:
    is_macos = sys.platform == "darwin"
    is_windows = sys.platform == "win32"
    if not (is_macos or is_windows) and not skip_launchctl:
        raise RuntimeError(
            "Agent Sync 开机自启安装程序当前支持 macOS 与 Windows（预览版）。"
            "如需在 Linux 体验，请先加 `--skip-launchctl` 参数下载文件，再运行 `python3 ~/.agent-sync/bin/agent_sync_helper.py --serve` 前台启动。"
        )

    home_path = (home or Path.home()).expanduser()
    local_root = _resolve_local_source_root()

    plist_path = home_path / "Library/LaunchAgents" / f"{LABEL}.plist"
    plist_unchanged = False
    if is_macos and not skip_launchctl:
        expected_plist = _build_plist_data(home_path, port)
        plist_unchanged = _preflight(plist_path, port, base_url, expected_plist=expected_plist)
    elif is_windows and not skip_launchctl:
        _preflight_port_only(port)
        _stop_windows_daemon(home_path, port)

    # 1. Inspect existing LaunchAgents BEFORE overwriting so legacy `--repo-dir` & device ID are preserved
    legacy_info = _inspect_existing_launchagents(home_path) if is_macos else {
        "found_existing": False,
        "legacy_repo_dir": None,
        "legacy_github_repo": None,
        "legacy_device_id": None,
        "legacy_display_name": None,
        "obsolete_plists": [],
    }

    # 2. Atomically install/overwrite helper & static web assets (cleaning stale cache/files)
    helper_script, web_dir, had_prev_v2 = _install_files(home=home_path, base_url=base_url, local_root=local_root)
    upgraded = bool(had_prev_v2 or legacy_info.get("found_existing"))

    # 3. Merge/preserve config & migrate legacy V1 cross-device repo binding if detected
    cfg, migrated_repo = _update_config(home_path, base_url, device_id, display_name, legacy_info)
    helper = _load_installed_helper(home_path)

    state_dir = home_path / ".agent-sync/logs"
    state_dir.mkdir(parents=True, exist_ok=True)

    health = None
    cleaned_plists: list[str] = []
    startup_entry: str | None = None

    if not skip_launchctl and is_macos:
        plist_data = _build_plist_data(home_path, port, helper_script=helper_script)
        uid = os.getuid()
        domain = f"gui/{uid}"
        restarted_in_place = False
        if plist_unchanged and _plist_matches(plist_path, plist_data):
            cleaned_plists = _clean_obsolete_plists(domain, legacy_info.get("obsolete_plists") or [])
            kick = subprocess.run(["launchctl", "kickstart", "-k", f"{domain}/{LABEL}"], capture_output=True, text=True)
            if kick.returncode == 0:
                restarted_in_place = True
            else:
                _stop_existing_daemons(home_path, port, [])
        else:
            # Install a complete plist before unloading the old service.
            try:
                with tempfile.NamedTemporaryFile(dir=plist_path.parent, prefix=".agent-sync-", delete=False) as fh:
                    plistlib.dump(plist_data, fh)
                try:
                    os.replace(fh.name, plist_path)
                finally:
                    Path(fh.name).unlink(missing_ok=True)
            except PermissionError as exc:
                raise _launchagent_permission_error(base_url, port) from exc
            cleaned_plists = _stop_existing_daemons(home_path, port, legacy_info.get("obsolete_plists") or [])

        if not restarted_in_place:
            boot = subprocess.run(["launchctl", "bootstrap", domain, str(plist_path)], capture_output=True, text=True)
            if boot.returncode != 0:
                subprocess.run(["launchctl", "unload", str(plist_path)], capture_output=True, text=True)
                load_res = subprocess.run(["launchctl", "load", "-w", str(plist_path)], capture_output=True, text=True)
                if load_res.returncode != 0:
                    raise RuntimeError("macOS 未能启动助手。请在 Mac 的「终端」中重新运行安装命令。")

        health = _verify_running(port, helper, cfg, web_dir)
    elif not skip_launchctl and is_windows:
        vbs_path = _windows_startup_vbs_path(home_path)
        vbs_path.parent.mkdir(parents=True, exist_ok=True)
        vbs_path.write_text(_build_windows_startup_vbs(_windows_pythonw(), helper_script, port), encoding="utf-8")
        startup_entry = str(vbs_path)
        _start_windows_daemon(home_path, helper_script, port)
        health = _verify_running(port, helper, cfg, web_dir, attempts=40)
    else:
        for _, old_plist in legacy_info.get("obsolete_plists") or []:
            try:
                old_plist.unlink(missing_ok=True)
                cleaned_plists.append(str(old_plist))
            except OSError:
                pass

    # If cross-device GitHub or Sync Folder mode is bound, refresh ledger cleanly on reinstall/upgrade
    ledger_sync_ok = None
    if not skip_launchctl and cfg.get("mode") in ("github", "folder"):
        try:
            lres = helper.publish_snapshot_to_ledger(home=home_path, force=False, fetch_main=(cfg.get("mode") == "github"))
            ledger_sync_ok = bool(lres.get("ok"))
        except Exception:
            ledger_sync_ok = False

    board = helper.build_board_state(home=home_path, fetch_remote=not skip_launchctl)
    snap = board["local_device"]
    peers = [d["device"]["display_name"] for d in board["devices"][1:]]

    return {
        "ok": True,
        "upgraded": upgraded,
        "helper_version": helper.HELPER_VERSION,
        "platform_preview": is_windows,
        "local_url": f"http://127.0.0.1:{port}",
        "mode": snap["meta"]["mode"],
        "github_repo": cfg.get("github_repo"),
        "sync_folder_dir": cfg.get("sync_folder_dir"),
        "migrated_legacy_repo": migrated_repo,
        "connected_peers": peers,
        "ledger_sync_ok": ledger_sync_ok,
        "cleaned_obsolete_plists": cleaned_plists,
        "startup_entry": startup_entry,
        "device": {
            "id": cfg["device_id"],
            "display_name": cfg["display_name"],
            "platform": cfg["platform"],
        },
        "detected_clients": [c["name"] for c in snap["clients"]],
        "skills_count": len(snap["skills"]),
        "local_only_skills_count": sum(1 for s in snap["skills"] if s.get("scope") == "local_only"),
        "web_ui_dir": str(web_dir),
        "uninstall_command": "python ~/.agent-sync/bin/uninstall_helper.py" if is_windows else "python3 ~/.agent-sync/bin/uninstall_helper.py",
        "health_ok": bool(health and health.get("ok")) if not skip_launchctl else None,
    }


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = argparse.ArgumentParser(description="Install or seamlessly upgrade Agent Sync local helper.")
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
