#!/usr/bin/env python3
"""Sync public web assets & installer scripts into `cloud/public/` and run release privacy audit."""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import sys

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_SRC = BASE_DIR / "public"
HELPER_SRC = BASE_DIR / "helper"
CLOUD_DIR = BASE_DIR / "cloud"
CLOUD_PUBLIC = CLOUD_DIR / "public"
CLOUD_INSTALL = CLOUD_PUBLIC / "install"
LEGACY_BUNDLE = CLOUD_DIR / "api" / "_data" / "bundle.json"

WEB_ASSETS = ("index.html", "styles.css", "app.js", "favicon.svg")
INSTALL_MAP = {
    "install_helper.py": "install.py",
    "agent_sync_helper.py": "agent_sync_helper.py",
    "uninstall_helper.py": "uninstall.py",
}

# Generic release audit checks (tokens, raw user home paths, wildcard CORS)
AUDIT_REGEXES: list[tuple[str, re.Pattern[str]]] = [
    ("raw_home_path", re.compile(r"/Users/(?!alice\b|bob\b|example\b)[A-Za-z0-9_.-]+")),
    ("github_token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})")),
    ("api_key", re.compile(r"\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z\-_]{20,})\b")),
    ("wildcard_vercel_cors", re.compile(r'endswith\(\s*["\']\.vercel\.app["\']\s*\)')),
]


def audit_directory(root: Path) -> list[str]:
    findings: list[str] = []
    skip_dirs = {".git", ".vercel", "node_modules", "__pycache__"}
    skip_files = {".env", ".env.local"}
    for path in sorted(root.rglob("*")):
        if any(part in skip_dirs for part in path.parts):
            continue
        if not path.is_file() or path.name in skip_files:
            continue
        if path.suffix.lower() not in (".py", ".js", ".mjs", ".html", ".css", ".json", ".md", ".txt", ".svg"):
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        rel = path.relative_to(root).as_posix()
        for rule, pat in AUDIT_REGEXES:
            if pat.search(text):
                findings.append(f"{rel}: matched `{rule}`")
    return findings


def build_public_release() -> dict:
    # Remove legacy private snapshot bundle if still present
    removed_legacy = False
    if LEGACY_BUNDLE.exists():
        LEGACY_BUNDLE.unlink()
        removed_legacy = True
        try:
            LEGACY_BUNDLE.parent.rmdir()
        except OSError:
            pass

    CLOUD_PUBLIC.mkdir(parents=True, exist_ok=True)
    CLOUD_INSTALL.mkdir(parents=True, exist_ok=True)

    synced_files: list[str] = []
    for asset in WEB_ASSETS:
        src = PUBLIC_SRC / asset
        dst = CLOUD_PUBLIC / asset
        shutil.copy2(src, dst)
        synced_files.append(dst.relative_to(BASE_DIR).as_posix())

    for src_name, dst_name in INSTALL_MAP.items():
        src = HELPER_SRC / src_name
        dst = CLOUD_INSTALL / dst_name
        shutil.copy2(src, dst)
        synced_files.append(dst.relative_to(BASE_DIR).as_posix())

    findings = audit_directory(BASE_DIR)
    if findings:
        raise RuntimeError(f"Release privacy/security audit failed: {findings}")

    return {
        "ok": True,
        "removed_legacy_bundle": removed_legacy,
        "synced_files": synced_files,
        "audit_passed": True,
    }


def main() -> int:
    res = build_public_release()
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
