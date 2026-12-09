#!/usr/bin/env python3
"""Build the sanitized cloud bundle (`cloud/api/_data/bundle.json`) and sync cloud public assets."""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import sys

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_SRC = BASE_DIR / "public"
CLOUD_DIR = BASE_DIR / "cloud"
CLOUD_PUBLIC = CLOUD_DIR / "public"
CLOUD_BUNDLE = CLOUD_DIR / "api" / "_data" / "bundle.json"

sys.path.insert(0, str(BASE_DIR))
import scanner  # noqa: E402


def scrub_obj(value, home: Path):
    home_str = str(home)
    user = home.name
    if isinstance(value, str):
        text = value.replace(home_str, "~")
        if user:
            text = text.replace(f"/Users/{user}", "~")
        return scanner.scrub_secret_text(text)
    if isinstance(value, list):
        return [scrub_obj(v, home) for v in value]
    if isinstance(value, dict):
        return {k: scrub_obj(v, home) for k, v in value.items()}
    return value


def build_cloud_bundle(*, home: Path | None = None, repo_dir: Path | None = None) -> dict:
    home_path = (home or Path.home()).expanduser()
    skills_repo = (repo_dir or (home_path / ".local/share/codex-workbuddy-skills")).expanduser()

    state = scanner.collect_board_state(home=home_path, repo_dir=skills_repo, check_remote=True, include_demo=False)
    if not state["shareable_snapshot"]["secret_guard_passed"]:
        raise RuntimeError(f"Secret guard failed: {state['shareable_snapshot']['secret_guard_findings']}")

    # Strip internal-only heavy fields not needed by the cloud read-only UI
    cloud_state = {
        "generated_at": state["generated_at"],
        "runtime_mode": "cloud",
        "read_only": True,
        "verdict": state["verdict"],
        "local_device": dict(state["local_device"]),
        "devices": list(state["devices"]),
        "cross_device_diff": state["cross_device_diff"],
        "onboard_prompt": state["onboard_prompt"],
    }
    cloud_state["local_device"]["device"] = {
        **cloud_state["local_device"]["device"],
        "short_label": "Home Mac",
    }
    if cloud_state["devices"]:
        cloud_state["devices"][0] = cloud_state["local_device"]

    # Pre-build sanitized details for every skill, global rules, and every task
    details: dict[str, dict] = {}
    for u in cloud_state["cross_device_diff"].get("unified_skills", []):
        sname = u["name"]
        d = scanner.get_item_detail("skill", sname, home=home_path, repo_dir=skills_repo)
        if d:
            details[f"skill:{sname}"] = d

    rule_detail = scanner.get_item_detail("rule", "global-rules", home=home_path, repo_dir=skills_repo)
    if rule_detail:
        details["rule:global-rules"] = rule_detail

    for dev in cloud_state.get("devices", []):
        for a in dev.get("automations", []):
            aid = a["id"]
            if f"task:{aid}" in details:
                continue
            d = scanner.get_item_detail("task", aid, home=home_path, repo_dir=skills_repo)
            if d:
                details[f"task:{aid}"] = d

    bundle = scrub_obj({"state": cloud_state, "details": details}, home_path)

    # Enforce strict secret guard across the entire cloud bundle
    findings = scanner.run_secret_guard(bundle, home_path)
    if findings:
        raise RuntimeError(f"Cloud bundle blocked by secret guard: {findings}")

    # Sync shared frontend assets into cloud/public/ and verify zero personal leaks in public static assets
    CLOUD_PUBLIC.mkdir(parents=True, exist_ok=True)
    for asset_name in ("index.html", "styles.css", "app.js", "favicon.svg"):
        src = PUBLIC_SRC / asset_name
        dst = CLOUD_PUBLIC / asset_name
        shutil.copy2(src, dst)
        content = dst.read_text(encoding="utf-8")
        for forbidden in (f"/Users/{home_path.name}", "codex-workbuddy-skills", "gho_", "ghp_"):
            if forbidden in content:
                raise RuntimeError(f"Forbidden string `{forbidden}` leaked into public asset `{asset_name}`")

    CLOUD_BUNDLE.parent.mkdir(parents=True, exist_ok=True)
    CLOUD_BUNDLE.write_text(json.dumps(bundle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return {
        "ok": True,
        "bundle_path": str(CLOUD_BUNDLE),
        "bundle_bytes": CLOUD_BUNDLE.stat().st_size,
        "skills_count": len(cloud_state["cross_device_diff"].get("unified_skills", [])),
        "details_count": len(details),
        "secret_guard_passed": True,
    }


def main() -> int:
    res = build_cloud_bundle()
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
