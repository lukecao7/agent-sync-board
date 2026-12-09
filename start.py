#!/usr/bin/env python3
"""Start Agent Sync Board in the background or reuse an already-running instance."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError
from urllib.request import urlopen


def check_health(port: int) -> bool:
    try:
        with urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1.2) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode("utf-8"))
            return bool(data.get("ok") and data.get("service") == "agent-sync-board")
    except (URLError, OSError, json.JSONDecodeError):
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4391)
    args = parser.parse_args()

    url = f"http://127.0.0.1:{args.port}"
    if check_health(args.port):
        print(json.dumps({"ok": True, "reused": True, "url": url}, ensure_ascii=False))
        return 0

    server_py = Path(__file__).resolve().parent / "server.py"
    log_path = Path(tempfile.gettempdir()) / f"agent-sync-board-{args.port}.log"
    with open(log_path, "ab") as log_file:
        proc = subprocess.Popen(
            [sys.executable, str(server_py), "--port", str(args.port)],
            stdin=subprocess.DEVNULL,
            stdout=log_file,
            stderr=log_file,
            start_new_session=True,
            close_fds=True,
        )

    for _ in range(30):
        if check_health(args.port):
            print(
                json.dumps(
                    {"ok": True, "reused": False, "url": url, "pid": proc.pid, "log": str(log_path)},
                    ensure_ascii=False,
                )
            )
            return 0
        if proc.poll() is not None:
            break
        time.sleep(0.15)

    print(
        json.dumps(
            {"ok": False, "error": "Server failed to start", "url": url, "log": str(log_path)},
            ensure_ascii=False,
        ),
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
