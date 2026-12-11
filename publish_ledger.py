#!/usr/bin/env python3
"""Publish this machine's sanitized device snapshot to the `sync-ledger` branch (GitHub mode)."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

HELPER_DIR = Path(__file__).resolve().parent / "helper"
if str(HELPER_DIR) not in sys.path:
    sys.path.insert(0, str(HELPER_DIR))

from agent_sync_helper import publish_snapshot_to_ledger  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description="Publish sanitized device state to sync-ledger branch.")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--repo-dir", type=Path, default=None)
    args = parser.parse_args()
    res = publish_snapshot_to_ledger(repo_dir=args.repo_dir, force=args.force, dry_run=args.dry_run)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
