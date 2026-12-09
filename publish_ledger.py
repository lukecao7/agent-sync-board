#!/usr/bin/env python3
"""Publish this machine's sanitized device snapshot to the isolated `sync-ledger` branch."""
from __future__ import annotations

import argparse
from datetime import datetime
import json
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import scanner  # noqa: E402


LEDGER_README = """# Agent Sync Ledger

This orphan branch stores strictly sanitized per-device status shards (`devices/<device-id>.json`) for Agent Sync Board.

- Each computer only writes its own `devices/<device-id>.json` file, eliminating cross-device merge conflicts.
- No prompt bodies, API keys, tokens, or raw home usernames are allowed; every write passes `run_secret_guard`.
"""


def run_git(args: list[str], cwd: Path, check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=30,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed ({proc.returncode}): {(proc.stderr or proc.stdout).strip()}")
    return proc


def publish_ledger(
    *,
    repo_dir: Path | None = None,
    home: Path | None = None,
    dry_run: bool = False,
) -> dict:
    home_path = (home or Path.home()).expanduser()
    skills_repo = (repo_dir or (home_path / ".local/share/codex-workbuddy-skills")).expanduser()
    if not (skills_repo / ".git").exists():
        raise RuntimeError(f"Skills git repo not found: {skills_repo}")

    state = scanner.collect_board_state(home=home_path, repo_dir=skills_repo, check_remote=True, include_demo=False)
    bundle = state["shareable_snapshot"]
    if not bundle.get("secret_guard_passed"):
        raise RuntimeError(f"Secret guard blocked publish: {bundle.get('secret_guard_findings')}")

    snapshot = json.loads(json.dumps(bundle["snapshot"]))
    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
    snapshot.setdefault("timestamps", {})["last_ledger_report_at"] = now_iso

    # Re-run secret guard on final payload
    final_findings = scanner.run_secret_guard(snapshot, home_path)
    if final_findings:
        raise RuntimeError(f"Final secret guard blocked publish: {final_findings}")

    device_id = snapshot["device"]["id"]
    rel_file = f"devices/{device_id}.json"
    payload_text = json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n"

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "device_id": device_id,
            "file": rel_file,
            "bytes": len(payload_text.encode("utf-8")),
            "secret_guard_passed": True,
        }

    # Fetch remote sync-ledger if it exists
    fetch_proc = run_git(
        ["fetch", "--no-tags", "origin", "refs/heads/sync-ledger:refs/remotes/origin/sync-ledger"],
        cwd=skills_repo,
        check=False,
    )
    remote_exists = fetch_proc.returncode == 0

    with tempfile.TemporaryDirectory(prefix="agent-sync-ledger-") as tmp:
        wt = Path(tmp) / "wt"
        try:
            if remote_exists:
                run_git(["worktree", "add", "--detach", str(wt), "refs/remotes/origin/sync-ledger"], cwd=skills_repo)
                run_git(["checkout", "-B", "sync-ledger", "refs/remotes/origin/sync-ledger"], cwd=wt)
            else:
                run_git(["worktree", "add", "--detach", str(wt)], cwd=skills_repo)
                run_git(["checkout", "--orphan", "sync-ledger"], cwd=wt)
                run_git(["rm", "-rf", "."], cwd=wt, check=False)

            readme_path = wt / "README.md"
            if not readme_path.exists():
                readme_path.write_text(LEDGER_README, encoding="utf-8")

            target_path = wt / rel_file
            target_path.parent.mkdir(parents=True, exist_ok=True)
            target_path.write_text(payload_text, encoding="utf-8")

            run_git(["add", "README.md", rel_file], cwd=wt)
            status = run_git(["status", "--porcelain"], cwd=wt).stdout.strip()
            if not status:
                commit_sha = run_git(["rev-parse", "--short", "HEAD"], cwd=wt).stdout.strip()
                return {
                    "ok": True,
                    "changed": False,
                    "device_id": device_id,
                    "file": rel_file,
                    "commit": commit_sha,
                    "branch": "sync-ledger",
                }

            run_git(["commit", "-m", f"Update sync ledger for {device_id}"], cwd=wt)
            if remote_exists:
                run_git(["pull", "--rebase", "origin", "sync-ledger"], cwd=wt)
            run_git(["push", "origin", "HEAD:refs/heads/sync-ledger"], cwd=wt)
            commit_sha = run_git(["rev-parse", "--short", "HEAD"], cwd=wt).stdout.strip()
            return {
                "ok": True,
                "changed": True,
                "device_id": device_id,
                "file": rel_file,
                "commit": commit_sha,
                "branch": "sync-ledger",
                "secret_guard_passed": True,
            }
        finally:
            run_git(["worktree", "remove", "--force", str(wt)], cwd=skills_repo, check=False)
            run_git(["worktree", "prune"], cwd=skills_repo, check=False)


def main() -> int:
    parser = argparse.ArgumentParser(description="Publish sanitized device state to sync-ledger branch.")
    parser.add_argument("--dry-run", action="store_true", help="Validate snapshot without pushing to GitHub.")
    args = parser.parse_args()
    res = publish_ledger(dry_run=args.dry_run)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
