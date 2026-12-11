#!/usr/bin/env python3
"""Local HTTP server entrypoint for Agent Sync Board (delegates to standalone helper)."""
from __future__ import annotations

import argparse
from pathlib import Path
import sys

HELPER_DIR = Path(__file__).resolve().parent / "helper"
if str(HELPER_DIR) not in sys.path:
    sys.path.insert(0, str(HELPER_DIR))

from agent_sync_helper import DEFAULT_PORT, WATCH_INTERVAL_SECONDS, create_helper_server, serve_daemon  # noqa: E402


def create_server(host: str = "127.0.0.1", port: int = DEFAULT_PORT, home: Path | None = None):
    if host not in ("127.0.0.1", "localhost"):
        raise ValueError("Agent Sync only binds to localhost (127.0.0.1).")
    srv, _ = create_helper_server(home=(home or Path.home()).expanduser(), port=port)
    return srv


def main() -> int:
    parser = argparse.ArgumentParser(description="Run Agent Sync local server on 127.0.0.1.")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--watch-interval", type=int, default=WATCH_INTERVAL_SECONDS)
    parser.add_argument("--repo-dir", type=Path, default=None)
    args = parser.parse_args()
    return serve_daemon(Path.home(), args.port, args.watch_interval, repo_override=args.repo_dir)


if __name__ == "__main__":
    raise SystemExit(main())
