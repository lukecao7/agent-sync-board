#!/usr/bin/env python3
"""Read-only scanner, sanitizer, and multi-device diff engine for Agent Sync Board."""
from __future__ import annotations

from datetime import datetime, timezone
import difflib
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import sqlite3
import subprocess
import tomllib
from typing import Any

MARKER_START = "<!-- SYNCED:GLOBAL_COLLAB_RULES:START -->"
MARKER_END = "<!-- SYNCED:GLOBAL_COLLAB_RULES:END -->"
PLAIN_SPEAK_HEADING = "\n# 说人话"
RETIRED_SKILLS = (
    "challenge-plan",
    "challenge-review",
    "socratic-dialogue",
    "fireworks-tech-graph",
    "html-workbench",
    "topic-refiner",
    "write-prd",
)
LOCAL_ONLY_DIRS = {
    ".git",
    "node_modules",
    "__pycache__",
    ".tmp",
    ".venv",
    "venv",
    ".html-workbench",
    ".DS_Store",
}

SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("github_pat", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("github_fine_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("openai_key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b")),
    ("anthropic_key", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b")),
    ("private_key_block", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("bearer_token", re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{16,}")),
    ("kv_secret", re.compile(r"(?i)\b(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*['\"]?[^\s'\"]{8,}")),
]

DAY_MAP = {
    "MO": "周一",
    "TU": "周二",
    "WE": "周三",
    "TH": "周四",
    "FR": "周五",
    "SA": "周六",
    "SU": "周日",
}


def now_local_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def ts_to_iso(ts: float | int | None, is_ms: bool = False) -> str | None:
    if ts is None:
        return None
    try:
        sec = float(ts) / 1000.0 if is_ms else float(ts)
        if sec <= 0:
            return None
        return datetime.fromtimestamp(sec).astimezone().isoformat(timespec="seconds")
    except (ValueError, OSError, OverflowError):
        return None


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def slugify_device_id(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return slug or "local-device"


def mask_path(path_str: str, home: Path) -> str:
    home_str = str(home)
    out = path_str
    if out == home_str:
        out = "~"
    elif out.startswith(home_str + "/"):
        out = "~" + out[len(home_str):]
    out = re.sub(r"/Users/[^/\s]+", "~", out)
    out = re.sub(r"user-[0-9a-fA-F-]{8,}-", "user-****-", out)
    return out


def scrub_secret_text(text: str) -> str:
    cleaned = text
    for _, pat in SECRET_PATTERNS:
        cleaned = pat.sub("[REDACTED]", cleaned)
    return cleaned


def run_secret_guard(payload: Any, home: Path) -> list[dict[str, str]]:
    """Scan serialized JSON payload for leaked secrets or raw user home paths."""
    serialized = json.dumps(payload, ensure_ascii=False)
    findings: list[dict[str, str]] = []
    for label, pat in SECRET_PATTERNS:
        if pat.search(serialized):
            findings.append({"rule": label, "detail": f"检测到疑似敏感凭证模式 ({label})"})
    raw_home = str(home)
    if raw_home and raw_home in serialized:
        findings.append({"rule": "raw_home_path", "detail": "检测到未脱敏的本机绝对主目录路径"})
    for forbidden_key in ('"prompt":', '"target_thread_id":', '"account_id":', '"auth_token":'):
        if forbidden_key in serialized:
            findings.append({"rule": "forbidden_field", "detail": f"检测到禁止上传字段 {forbidden_key}"})
    return findings


def run_cmd(
    args: list[str],
    cwd: Path | None = None,
    timeout: float = 5.0,
    strip_output: bool = True,
) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            args,
            cwd=str(cwd) if cwd else None,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        out = proc.stdout.strip() if strip_output else proc.stdout.rstrip("\r\n")
        err = proc.stderr.strip() if strip_output else proc.stderr.rstrip("\r\n")
        return proc.returncode, out, err
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 124, "", str(exc)


def get_device_identity() -> dict[str, str]:
    rc1, computer_name, _ = run_cmd(["scutil", "--get", "ComputerName"], timeout=2.0)
    rc2, local_host, _ = run_cmd(["scutil", "--get", "LocalHostName"], timeout=2.0)
    display_name = computer_name if rc1 == 0 and computer_name else platform.node()
    host_slug = local_host if rc2 == 0 and local_host else platform.node()
    os_name = "macOS" if platform.system() == "Darwin" else platform.system()
    arch = platform.machine() or "unknown"
    return {
        "id": slugify_device_id(host_slug),
        "display_name": display_name,
        "hostname_slug": host_slug,
        "platform": f"{os_name} · {arch}",
        "source_kind": "live_local",
        "is_demo": False,
    }


def build_antigravity_desired(existing: str, source_rules: str) -> str:
    normalized = source_rules.strip()
    idx = existing.find(PLAIN_SPEAK_HEADING)
    if idx != -1:
        return normalized + "\n" + existing[idx:]
    if existing.startswith("# 说人话"):
        return normalized + "\n\n" + existing
    return normalized + "\n"


def build_workbuddy_desired(existing: str, source_rules: str) -> str:
    lines = source_rules.strip().splitlines()
    body_lines = lines[1:] if lines and lines[0].strip() == "# 协作偏好" else lines
    body = "\n".join(body_lines).strip()
    synced_block = (
        f"{MARKER_START}\n"
        f"## 全局协作偏好（同步自 ~/.codex/AGENTS.md）\n\n"
        f"{body}\n"
        f"{MARKER_END}"
    )
    start_idx = existing.find(MARKER_START)
    end_idx = existing.find(MARKER_END)
    if start_idx != -1 and end_idx != -1 and end_idx > start_idx:
        before = existing[:start_idx].rstrip()
        after = existing[end_idx + len(MARKER_END):].lstrip("\n")
        parts = [p for p in (before, synced_block, after) if p]
        return "\n\n".join(parts).rstrip() + "\n"
    prefix = existing.rstrip()
    if prefix:
        return prefix + "\n\n" + synced_block + "\n"
    return synced_block + "\n"


def extract_headings(text: str, limit: int = 6) -> list[str]:
    headings: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            headings.append(stripped)
            if len(headings) >= limit:
                break
    return headings


def build_short_diff(existing: str, desired: str, label: str, max_lines: int = 32) -> list[str]:
    if existing == desired:
        return []
    diff = list(
        difflib.unified_diff(
            existing.splitlines(),
            desired.splitlines(),
            fromfile=f"当前 {label}",
            tofile=f"期望 {label}",
            lineterm="",
            n=2,
        )
    )
    if len(diff) > max_lines:
        return diff[:max_lines] + [f"...（其余 {len(diff) - max_lines} 行差异已折叠）"]
    return diff


def classify_skill_category(name: str, description: str) -> tuple[str, str]:
    """Classify any skill into a general MECE category for consulting-style grouping."""
    lname = name.lower()
    if any(m in lname for m in ("antlog", "atc", "dataphin", "grow-insight", "local-app-dev", "spm-router", "usr-env-init")):
        return "ant_work", "蚂蚁专属"
    blob = f"{name} {description}".lower()
    if any(k in blob for k in ("design", "graph", "chart", "html", "ui", "css", "visual", "图", "视觉", "网页", "界面", "排版", "麦肯锡")):
        return "visual", "视觉与图表"
    if any(k in blob for k in ("speak", "prd", "topic", "write", "doc", "review", "表达", "写作", "改稿", "需求", "专题", "文档", "审稿")):
        return "writing", "表达与产品"
    return "workflow", "工作流与效率"


def read_skill_description(skill_dir: Path) -> str:
    """Return a clean, complete 1-line Chinese description without mid-sentence ellipsis."""
    curated = {
        "fireworks-tech-graph": "生成精确布局的架构图、流程图与技术示意图",
        "frontend-design": "网页与组件的视觉排版及交互设计规范",
        "html-workbench": "将 Markdown 转为可编辑网页并双向保存",
        "mckinsey-design": "麦肯锡与贝恩风格的咨询级表格、图表与排版规范",
        "plain-speak": "中文回答、分析与改稿的「说人话」表达规范",
        "ship": "/ship 一键验收交付与收尾清理、/park 暂存现场",
        "topic-refiner": "TideWatch 专题的新建、改稿与事实核对",
        "video-ingest": "从运动相机、存储卡与相册导入整理视频素材",
        "write-prd": "把产品决定写成可执行需求与验收标准",
    }
    if skill_dir.name in curated:
        return curated[skill_dir.name]

    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file():
        return "自定义共享技能"
    try:
        lines = skill_md.read_text(encoding="utf-8", errors="replace").splitlines()[:24]
    except OSError:
        return "自定义共享技能"
    desc = ""
    for line in lines:
        if line.startswith("description:"):
            desc = line.split(":", 1)[1].strip().strip('"').strip("'")
            break
    if not desc:
        return "自定义共享技能"
    # Take the first complete sentence/clause cleanly without ever slicing mid-word
    for sep in ("。", "；", "：", ";"):
        if sep in desc:
            head = desc.split(sep, 1)[0].strip()
            if 6 <= len(head) <= 32:
                return head
    return desc if len(desc) <= 32 else desc[:30].rstrip("，、和与及的")


def inspect_skill_git_state(repo_dir: Path, skill_name: str) -> dict[str, Any]:
    """Check whether a skill is tracked and up-to-date in Git / remote."""
    if not (repo_dir / ".git").exists():
        return {"tracked": False, "dirty": True, "last_commit_at": None, "synced_to_github": False}
    rel = f"skills/{skill_name}"
    rc_log, log_out, _ = run_cmd(["git", "log", "-1", "--format=%cI", "--", rel], cwd=repo_dir)
    last_commit_at = log_out.strip() if rc_log == 0 and log_out.strip() else None
    rc_st, st_out, _ = run_cmd(["git", "status", "--porcelain=v1", "--", rel], cwd=repo_dir, strip_output=False)
    dirty = bool(rc_st == 0 and st_out.strip())
    tracked = last_commit_at is not None
    # Also check if origin/main includes this commit (not ahead locally)
    synced_to_github = False
    if tracked and not dirty:
        rc_om, om_out, _ = run_cmd(["git", "log", "-1", "--format=%cI", "origin/main", "--", rel], cwd=repo_dir)
        om_at = om_out.strip() if rc_om == 0 and om_out.strip() else None
        if om_at:
            synced_to_github = (om_at == last_commit_at)
            last_commit_at = om_at
        else:
            # Local repo without origin remote (e.g. sandbox test)
            rc_has_origin, _, _ = run_cmd(["git", "rev-parse", "--verify", "refs/remotes/origin/main"], cwd=repo_dir)
            synced_to_github = rc_has_origin != 0
    return {
        "tracked": tracked,
        "dirty": dirty,
        "last_commit_at": last_commit_at,
        "synced_to_github": synced_to_github,
    }


def simplify_automation_display(aid: str, raw_name: str, category: str, repos: list[str], syncs_github: bool) -> tuple[str, str]:
    """Produce a concise plain-Chinese task name and 1-line explanation."""
    name_lower = raw_name.lower()
    if "全局协作规则" in raw_name or aid == "sync-agent-rules":
        return "同步全局规则", "把本机协作规则对齐到各 AI 软件（暂未连 GitHub）" if not syncs_github else "对齐各 AI 软件规则并同步状态到 GitHub"
    if "长文伴读" in raw_name or "别刷忘了" in raw_name or "luke-tools" in " ".join(repos):
        return "同步开源小工具", "把长文伴读、别刷忘了推送到 GitHub 公开库"
    if "低风险本机清理" in raw_name or ("清理" in raw_name and category == "maintenance"):
        return "本机磁盘清理", "自动清理闲置开发缓存与过期测试素材"
    if "归档个人工作流" in raw_name:
        return "归档工作流脚本", "每周自动整理个人维护脚本"
    if "个人技能与规则同步" in raw_name:
        return "同步技能与规则", "检查技能与规则改动并推送到 GitHub"
    if "选材与来源校验" in raw_name:
        return "选材与来源 7 期总评", "每周复盘 TideWatch 日报选材与来源核验质量"
    if "三十年期美债" in raw_name:
        return "三十年期美债研判检查", "到期核查黄金专题中的三十年期美债研判结果"
    if "十年期美债" in raw_name:
        return "十年期美债研判检查", "到期核查黄金专题中的十年期美债研判结果"
    if "黄金品牌加价" in raw_name:
        return "黄金加价抓取", "每日抓取并推送中国黄金品牌加价数据"
    if "dreaming" in name_lower:
        return "TideWatch 记忆复盘", "每日更新读者偏好与专题关注记录"
    if "核心资产学习卡" in raw_name:
        return "核心资产周复盘", "每周做跨期复盘并更新学习卡"
    # General cleanup for all other tasks
    short = raw_name.split("：")[0].split(":")[0].strip()
    if len(short) > 14:
        short = short[:14] + "…"
    desc = f"{raw_name}" if raw_name != short else (f"推送至 {repos[0]}" if repos else "本机自动运行任务")
    if len(desc) > 32:
        desc = desc[:32] + "…"
    return short, desc


def compute_skill_hash(skill_dir: Path) -> tuple[str, int, str | None]:
    hasher = hashlib.sha256()
    file_count = 0
    latest_mtime = 0.0
    files: list[Path] = []
    for path in sorted(skill_dir.rglob("*")):
        rel = path.relative_to(skill_dir)
        if any(part in LOCAL_ONLY_DIRS for part in rel.parts) or path.suffix in (".pyc", ".pyo", ".bak"):
            continue
        if path.is_file():
            files.append(path)
    for path in files:
        rel_str = str(path.relative_to(skill_dir)).replace("\\", "/")
        data = path.read_bytes()
        hasher.update(rel_str.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(data)
        hasher.update(b"\x00")
        file_count += 1
        try:
            mt = path.stat().st_mtime
            if mt > latest_mtime:
                latest_mtime = mt
        except OSError:
            pass
    return hasher.hexdigest(), file_count, ts_to_iso(latest_mtime) if latest_mtime > 0 else None


_CRON_DOW_NAMES = {"SUN": 0, "MON": 1, "TUE": 2, "WED": 3, "THU": 4, "FRI": 5, "SAT": 6}
_CRON_DOW_CN = {0: "周日", 1: "周一", 2: "周二", 3: "周三", 4: "周四", 5: "周五", 6: "周六"}


def _expand_cron_dow(field: str) -> list[int] | None:
    if field in ("*", "?"):
        return [0, 1, 2, 3, 4, 5, 6]
    days: list[int] = []
    for seg in field.split(","):
        seg = seg.strip().upper()
        if not seg or "/" in seg:
            return None
        if "-" in seg:
            a, b = seg.split("-", 1)
            lo = _CRON_DOW_NAMES.get(a, int(a) if a.isdigit() else -1)
            hi = _CRON_DOW_NAMES.get(b, int(b) if b.isdigit() else -1)
            if lo < 0 or hi < 0 or lo > 7 or hi > 7:
                return None
            cur = 0 if lo == 7 else lo
            while True:
                norm = 0 if cur == 7 else cur
                if norm not in days:
                    days.append(norm)
                if cur == hi:
                    break
                cur = (cur + 1) % 8
                if len(days) > 7:
                    return None
        else:
            val = _CRON_DOW_NAMES.get(seg, int(seg) if seg.isdigit() else -1)
            if val < 0 or val > 7:
                return None
            norm = 0 if val == 7 else val
            if norm not in days:
                days.append(norm)
    return days if days else None


def parse_cron_human(cron_expr: str | None) -> str:
    raw = (cron_expr or "").strip()
    if not raw:
        return "周期任务"
    cleaned = re.sub(r"^(?:CRON_TZ|TZ)=\S+\s+", "", raw).strip()
    fields = cleaned.split()
    if len(fields) != 5:
        return cleaned
    minute, hour, dom, month, dow = fields
    if dom == "*" and month == "*" and dow == "*":
        m_step = re.fullmatch(r"\*/(\d+)", minute)
        if m_step and hour == "*":
            return f"每 {int(m_step.group(1))} 分钟"
        h_step = re.fullmatch(r"\*/(\d+)", hour)
        if h_step and minute.isdigit():
            n, mm = int(h_step.group(1)), int(minute)
            return f"每 {n} 小时" if mm == 0 else f"每 {n} 小时（:{mm:02d}）"
    if dom == "*" and month == "*":
        dow_days = _expand_cron_dow(dow)
        if dow_days is None:
            return cleaned
        dset = set(dow_days)
        if len(dset) == 7:
            day_prefix = "每天"
        elif dset == {1, 2, 3, 4, 5}:
            day_prefix = "工作日"
        elif dset == {0, 6}:
            day_prefix = "每周末"
        elif len(dow_days) == 1:
            day_prefix = f"每{_CRON_DOW_CN[dow_days[0]]}"
        else:
            ordered = sorted(dset, key=lambda x: (7 if x == 0 else x))
            day_prefix = "每" + "、".join(_CRON_DOW_CN[d] for d in ordered)
    elif month == "*" and dom.isdigit() and dow in ("*", "?"):
        day_prefix = f"每月 {int(dom)} 日"
    elif month.isdigit() and dom.isdigit() and dow in ("*", "?"):
        day_prefix = f"每年 {int(month)} 月 {int(dom)} 日"
    else:
        return cleaned
    if hour == "*" and minute.isdigit():
        mm = int(minute)
        tp = "每小时整点" if mm == 0 else f"每小时 :{mm:02d}"
        return tp if day_prefix == "每天" else f"{day_prefix} {tp}"
    hr_range = re.fullmatch(r"(\d+)-(\d+)(?:/(\d+))?", hour)
    if hr_range and minute.isdigit():
        h1, h2 = int(hr_range.group(1)), int(hr_range.group(2))
        step = int(hr_range.group(3)) if hr_range.group(3) else 1
        mm = int(minute)
        if 0 <= h1 <= 23 and 0 <= h2 <= 23 and 0 <= mm <= 59:
            step_txt = "每小时" if step == 1 else f"每 {step} 小时"
            return f"{day_prefix} {h1:02d}:{mm:02d}–{h2:02d}:{mm:02d} {step_txt}"
    if minute.isdigit() and all(p.isdigit() for p in hour.split(",")):
        mm = int(minute)
        hrs = [int(p) for p in hour.split(",")]
        if 0 <= mm <= 59 and all(0 <= h <= 23 for h in hrs):
            return f"{day_prefix} " + " / ".join(f"{h:02d}:{mm:02d}" for h in hrs)
    if hour.isdigit() and all(p.isdigit() for p in minute.split(",")):
        hh = int(hour)
        mins = [int(p) for p in minute.split(",")]
        if 0 <= hh <= 23 and all(0 <= m <= 59 for m in mins):
            return f"{day_prefix} " + " / ".join(f"{hh:02d}:{m:02d}" for m in mins)
    return cleaned


def parse_rrule_human(rrule: str | None) -> str:
    if not rrule:
        return "未设置周期"
    raw = rrule.strip()
    if raw.upper().startswith("RRULE:"):
        raw = raw[6:]
    parts: dict[str, str] = {}
    for item in raw.split(";"):
        if "=" in item:
            k, v = item.split("=", 1)
            parts[k.upper()] = v.strip()
    freq = parts.get("FREQ", "")
    hour = parts.get("BYHOUR")
    minute = parts.get("BYMINUTE", "0")
    interval = parts.get("INTERVAL", "1")
    time_str = ""
    if hour is not None:
        if "," in hour:
            time_str = " / ".join(f"{int(h):02d}:{int(minute):02d}" for h in hour.split(",") if h.isdigit())
        elif hour.isdigit() and minute.isdigit():
            time_str = f"{int(hour):02d}:{int(minute):02d}"
    if freq == "DAILY":
        prefix = "每天" if interval == "1" else f"每 {interval} 天"
        if parts.get("COUNT") == "1" and parts.get("BYMONTH") and parts.get("BYMONTHDAY"):
            return f"单次 {parts['BYMONTH']} 月 {parts['BYMONTHDAY']} 日 {time_str}".strip()
        return f"{prefix} {time_str}".strip()
    if freq == "WEEKLY":
        days_raw = [d.strip() for d in parts.get("BYDAY", "").split(",") if d.strip()]
        if len(days_raw) == 7:
            return f"每天 {time_str}".strip()
        days_cn = "、".join(DAY_MAP.get(d, d) for d in days_raw)
        if days_cn:
            return f"每{days_cn} {time_str}".strip()
        return f"每周 {time_str}".strip()
    if freq == "HOURLY":
        return f"每 {interval} 小时"
    if freq == "MINUTELY":
        return f"每 {interval} 分钟"
    if freq == "YEARLY":
        m = parts.get("BYMONTH", "")
        d = parts.get("BYMONTHDAY", "")
        once = "单次 " if parts.get("COUNT") == "1" else "每年 "
        if m and d:
            return f"{once}{m} 月 {d} 日 {time_str}".strip()
        return f"{once}{time_str}".strip()
    return raw


def classify_automation(name: str, prompt: str, cwds: list[str], repos: list[str]) -> tuple[str, str]:
    blob = f"{name} {' '.join(cwds)} {' '.join(repos)} {prompt[:500]}".lower()
    if any(k in blob for k in ("sync_global_rules", "codex-workbuddy-skills", "install.py", "全局协作规则", "技能同步", "skills")):
        return "sync", "规则与技能同步"
    if any(k in blob for k in ("luke-tools", "同步", "git push", "github")):
        if any(k in blob for k in ("日报", "周报", "topic", "scan", "dreaming", "潮汐", "tidewatch")):
            return "production", "业务生产与发布"
        return "sync", "跨端仓库同步"
    if any(k in blob for k in ("清理", "cleanup", "maintenance", "磁盘", "缓存")):
        return "maintenance", "本机清理与维护"
    if any(k in blob for k in ("日报", "周报", "dreaming", "验收", "总评", "复盘", "ripple", "tidewatch")):
        return "production", "业务生产与复盘"
    return "research", "专项跟踪与研发"


def scan_repo(repo_dir: Path, home: Path, check_remote: bool = True) -> dict[str, Any]:
    masked_path = mask_path(str(repo_dir), home)
    if not (repo_dir / ".git").exists():
        return {
            "name": repo_dir.name,
            "local_path": masked_path,
            "exists": False,
            "branch": None,
            "head_sha": None,
            "head_subject": None,
            "head_committed_at": None,
            "remote_url": None,
            "remote_ref": None,
            "remote_sha": None,
            "remote_checked_live": False,
            "ahead": 0,
            "behind": 0,
            "stale_days": None,
            "ledger_branch_exists": False,
            "untracked_files": [],
            "modified_files": [],
            "staged_files": [],
        }

    _, branch, _ = run_cmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_dir)
    _, head_line, _ = run_cmd(["git", "log", "-1", "--format=%h|%cI|%s"], cwd=repo_dir)
    head_sha, head_at, head_subject = (None, None, None)
    if "|" in head_line:
        parts = head_line.split("|", 2)
        head_sha, head_at, head_subject = parts[0], parts[1], parts[2]

    _, remote_url, _ = run_cmd(["git", "remote", "get-url", "origin"], cwd=repo_dir)
    repo_name = remote_url
    m = re.search(r"github\.com[:/]([^/]+/[^/.]+)", remote_url)
    if m:
        repo_name = m.group(1)

    _, local_remote_sha, _ = run_cmd(["git", "rev-parse", "--short", "origin/main"], cwd=repo_dir)
    remote_sha = local_remote_sha or None
    remote_checked_live = False
    ledger_branch_exists = False
    live_remote_error = None

    if check_remote:
        rc_ls, ls_out, ls_err = run_cmd(["git", "ls-remote", "--heads", "origin"], cwd=repo_dir, timeout=4.0)
        if rc_ls == 0 and ls_out:
            remote_checked_live = True
            for line in ls_out.splitlines():
                cols = line.split()
                if len(cols) == 2:
                    full_sha, ref = cols
                    if ref == "refs/heads/main":
                        remote_sha = full_sha[:7]
                    elif ref == "refs/heads/sync-ledger":
                        ledger_branch_exists = True
            if remote_sha and remote_sha != local_remote_sha:
                run_cmd(
                    ["git", "fetch", "--no-tags", "origin", "refs/heads/main:refs/remotes/origin/main"],
                    cwd=repo_dir,
                    timeout=5.0,
                )
        else:
            live_remote_error = ls_err or "无法连接远端（离线或超时）"

    if not ledger_branch_exists:
        rc_lb, _, _ = run_cmd(["git", "rev-parse", "--verify", "refs/remotes/origin/sync-ledger"], cwd=repo_dir)
        if rc_lb == 0:
            ledger_branch_exists = True

    ahead, behind = 0, 0
    rc_ab, ab_out, _ = run_cmd(["git", "rev-list", "--left-right", "--count", "HEAD...origin/main"], cwd=repo_dir)
    if rc_ab == 0 and ab_out:
        cols = ab_out.split()
        if len(cols) == 2 and cols[0].isdigit() and cols[1].isdigit():
            ahead, behind = int(cols[0]), int(cols[1])

    stale_days = None
    if head_at:
        try:
            dt = datetime.fromisoformat(head_at)
            delta = datetime.now().astimezone() - dt
            stale_days = max(0, delta.days)
        except ValueError:
            pass

    _, status_out, _ = run_cmd(
        ["git", "status", "--porcelain=v1", "-uall"],
        cwd=repo_dir,
        strip_output=False,
    )
    untracked_files: list[dict[str, Any]] = []
    modified_files: list[dict[str, Any]] = []
    staged_files: list[dict[str, Any]] = []
    for line in status_out.splitlines():
        if len(line) < 4:
            continue
        x, y = line[0], line[1]
        rel = line[3:].strip().strip('"')
        full = repo_dir / rel
        meta: dict[str, Any] = {
            "path": rel,
            "code": x + y,
            "size_bytes": full.stat().st_size if full.exists() and full.is_file() else 0,
            "mtime": ts_to_iso(full.stat().st_mtime) if full.exists() else None,
        }
        if x == "?" and y == "?":
            untracked_files.append(meta)
        else:
            if x not in (" ", "?"):
                staged_files.append(meta)
            if y not in (" ", "?"):
                modified_files.append(meta)

    return {
        "name": repo_name or repo_dir.name,
        "local_path": masked_path,
        "exists": True,
        "branch": branch or "main",
        "head_sha": head_sha,
        "head_subject": head_subject,
        "head_committed_at": head_at,
        "remote_ref": "origin/main",
        "remote_sha": remote_sha,
        "remote_checked_live": remote_checked_live,
        "remote_check_error": live_remote_error,
        "ahead": ahead,
        "behind": behind,
        "stale_days": stale_days,
        "ledger_branch_exists": ledger_branch_exists,
        "untracked_files": untracked_files,
        "modified_files": modified_files,
        "staged_files": staged_files,
    }


def parse_global_rule_digest(source_text: str) -> list[dict[str, str]]:
    """Parse real ~/.codex/AGENTS.md bullets into a clean consulting digest grouped by theme."""
    bullets: list[str] = []
    for raw in source_text.splitlines():
        line = raw.strip()
        if line.startswith("- "):
            bullets.append(line[2:].strip())
    if not bullets:
        return []

    def classify_rule_bullet(text: str) -> tuple[str, str]:
        if "plain-speak" in text or "简体中文" in text or "CEO" in text:
            return "表达与汇报", "表达规范"
        if "/ship" in text or "/park" in text:
            return "发布与收尾指令", "/ship · /park"
        if "授权" in text or "破坏性" in text or "可逆选择" in text or "执行请求" in text:
            return "执行与授权边界", "自主推进与确认门槛"
        if "根因" in text or "泛化" in text or "Prompt" in text:
            return "修复与规则原则", "根因修复 · 保持泛化"
        if "可复核" in text or "检索边界" in text or "GitHub" in text:
            return "核验与证据要求", "追到真实产物"
        if "Skill" in text or "最简方案" in text:
            return "协作与方案取舍", "最简可行 · 保留无关改动"
        return "其他规则", "通用约定"

    grouped: dict[str, list[str]] = {}
    order: list[str] = []
    for b in bullets:
        topic, _ = classify_rule_bullet(b)
        if topic not in grouped:
            grouped[topic] = []
            order.append(topic)
        # Keep readable concise form without leaking raw ~/.local paths as clutter
        clean = re.sub(r"`~/\.local/share/[^`]+`", "共享技能库", b)
        grouped[topic].append(clean)

    return [{"topic": t, "items": grouped[t]} for t in order]


def scan_rules(
    home: Path,
    repo_dir: Path,
    codex_dir: Path,
    gemini_dir: Path,
    workbuddy_dir: Path,
    claude_dir: Path,
    cursor_dir: Path,
) -> dict[str, Any]:
    source_path = codex_dir / "AGENTS.md"
    repo_canonical = repo_dir / "rules" / "AGENTS.global.md"
    source_exists = source_path.is_file()
    source_text = source_path.read_text(encoding="utf-8") if source_exists else ""
    source_sha = sha256_text(source_text.strip()) if source_exists else None

    source_in_git = False
    if source_exists:
        try:
            resolved = source_path.resolve()
            if str(resolved).startswith(str(repo_dir.resolve())):
                source_in_git = True
        except OSError:
            pass
    if repo_canonical.is_file() and source_exists:
        if sha256_text(repo_canonical.read_text(encoding="utf-8").strip()) == source_sha:
            source_in_git = True

    targets: list[dict[str, Any]] = []

    if source_exists:
        st = source_path.stat()
        targets.append(
            {
                "client_id": "codex",
                "client_name": "Codex",
                "path": mask_path(str(source_path), home),
                "mode": "canonical_source",
                "mode_label": "本机规则主文件",
                "status": "source_synced" if source_in_git else "source_outside_git",
                "synced": True,
                "sha256_short": source_sha[:12] if source_sha else None,
                "mtime": ts_to_iso(st.st_mtime),
                "total_lines": len(source_text.splitlines()),
                "synced_lines": len(source_text.splitlines()),
                "preserved_local_lines": 0,
                "preserved_local_sections": [],
                "diff_preview": [],
                "note": (
                    "已纳入 GitHub 私有库，其他电脑可直接拉取"
                    if source_in_git
                    else "只存在本机 ~/.codex/AGENTS.md，不在 Git 仓库里，其他电脑同步不到"
                ),
            }
        )

    # Antigravity ~/.gemini/GEMINI.md
    gemini_md = gemini_dir / "GEMINI.md"
    if gemini_dir.exists():
        existing = gemini_md.read_text(encoding="utf-8") if gemini_md.is_file() else ""
        desired = build_antigravity_desired(existing, source_text) if source_exists else existing
        synced = gemini_md.is_file() and source_exists and existing == desired
        idx = existing.find(PLAIN_SPEAK_HEADING)
        preserved_text = existing[idx:].strip() if idx != -1 else ""
        preserved_lines = len(preserved_text.splitlines()) if preserved_text else 0
        total_lines = len(existing.splitlines())
        targets.append(
            {
                "client_id": "antigravity",
                "client_name": "Antigravity",
                "path": mask_path(str(gemini_md), home),
                "mode": "prefix_preserve_tail",
                "mode_label": "只改顶部 · 保留下方正文",
                "status": "synced" if synced else ("missing" if not gemini_md.is_file() else "drifted"),
                "synced": synced,
                "sha256_short": sha256_text(existing)[:12] if existing else None,
                "mtime": ts_to_iso(gemini_md.stat().st_mtime) if gemini_md.is_file() else None,
                "total_lines": total_lines,
                "synced_lines": max(0, total_lines - preserved_lines),
                "preserved_local_lines": preserved_lines,
                "preserved_local_sections": extract_headings(preserved_text, limit=3) if preserved_text else [],
                "diff_preview": build_short_diff(existing, desired, "GEMINI.md") if not synced and source_exists else [],
                "note": (
                    f"顶部规则已与主文件对齐，下方 {preserved_lines} 行 # 说人话 正文原样保留"
                    if synced
                    else "内容与本机主文件不一致，需要重新同步"
                ),
            }
        )

    # WorkBuddy MEMORY.md + user-*/MEMORY.md
    wb_files: list[tuple[str, Path]] = []
    if (workbuddy_dir / "MEMORY.md").is_file():
        wb_files.append(("WorkBuddy (全局记忆)", workbuddy_dir / "MEMORY.md"))
    if workbuddy_dir.is_dir():
        for entry in sorted(workbuddy_dir.iterdir()):
            if entry.is_dir() and entry.name.startswith("user-"):
                cand = entry / "MEMORY.md"
                if cand.is_file():
                    wb_files.append(("WorkBuddy (个人空间)", cand))

    for wb_label, wb_path in wb_files:
        existing = wb_path.read_text(encoding="utf-8")
        desired = build_workbuddy_desired(existing, source_text) if source_exists else existing
        synced = source_exists and existing == desired
        s_idx = existing.find(MARKER_START)
        e_idx = existing.find(MARKER_END)
        if s_idx != -1 and e_idx != -1 and e_idx > s_idx:
            before = existing[:s_idx].strip()
            after = existing[e_idx + len(MARKER_END):].strip()
            preserved_text = "\n\n".join(p for p in (before, after) if p)
            block_text = existing[s_idx:e_idx + len(MARKER_END)]
            synced_lines = len(block_text.splitlines())
        else:
            preserved_text = existing.strip()
            synced_lines = 0
        preserved_lines = len(preserved_text.splitlines()) if preserved_text else 0
        total_lines = len(existing.splitlines())
        targets.append(
            {
                "client_id": "workbuddy",
                "client_name": wb_label,
                "path": mask_path(str(wb_path), home),
                "mode": "marker_block",
                "mode_label": "只替换标记区块",
                "status": "synced" if synced else "drifted",
                "synced": synced,
                "sha256_short": sha256_text(existing)[:12],
                "mtime": ts_to_iso(wb_path.stat().st_mtime),
                "total_lines": total_lines,
                "synced_lines": synced_lines,
                "preserved_local_lines": preserved_lines,
                "preserved_local_sections": extract_headings(preserved_text, limit=4),
                "diff_preview": build_short_diff(existing, desired, wb_path.name) if not synced and source_exists else [],
                "note": (
                    f"只替换同步标记内的规则，文件里原有的 {preserved_lines} 行长期记忆没有改动"
                    if synced
                    else "标记区块与主文件不一致，或尚未写入同步标记"
                ),
            }
        )

    # Optional Claude Code / Cursor detection (future-ready cross-client adapter)
    if claude_dir.exists():
        claude_md = claude_dir / "CLAUDE.md"
        existing = claude_md.read_text(encoding="utf-8") if claude_md.is_file() else ""
        desired = build_workbuddy_desired(existing, source_text) if source_exists else existing
        synced = claude_md.is_file() and source_exists and existing == desired
        targets.append(
            {
                "client_id": "claude_code",
                "client_name": "Claude Code",
                "path": mask_path(str(claude_md), home),
                "mode": "marker_block",
                "mode_label": "标记区块无损替换",
                "status": "synced" if synced else ("missing" if not claude_md.is_file() else "drifted"),
                "synced": synced,
                "sha256_short": sha256_text(existing)[:12] if existing else None,
                "mtime": ts_to_iso(claude_md.stat().st_mtime) if claude_md.is_file() else None,
                "total_lines": len(existing.splitlines()),
                "synced_lines": 0,
                "preserved_local_lines": len(existing.splitlines()),
                "preserved_local_sections": extract_headings(existing, limit=3),
                "diff_preview": [],
                "note": "已检测到 ~/.claude，支持按标记区块无损同步",
            }
        )

    if cursor_dir.exists():
        cursor_rules = cursor_dir / "rules"
        targets.append(
            {
                "client_id": "cursor",
                "client_name": "Cursor",
                "path": mask_path(str(cursor_rules), home),
                "mode": "rules_dir",
                "mode_label": "独立规则文件",
                "status": "synced" if (cursor_rules / "global-collab-rules.mdc").is_file() else "missing",
                "synced": (cursor_rules / "global-collab-rules.mdc").is_file(),
                "sha256_short": None,
                "mtime": None,
                "total_lines": 0,
                "synced_lines": 0,
                "preserved_local_lines": 0,
                "preserved_local_sections": [],
                "diff_preview": [],
                "note": "已检测到 ~/.cursor",
            }
        )

    # Check backup history for last local align timestamp
    backup_root = home / ".local/state/codex-workbuddy-skills/rules-backups"
    backup_dirs = sorted(p for p in backup_root.iterdir() if p.is_dir()) if backup_root.is_dir() else []
    last_backup_at = ts_to_iso(backup_dirs[-1].stat().st_mtime) if backup_dirs else None

    target_mtimes = [t["mtime"] for t in targets if t["client_id"] != "codex" and t.get("mtime")]
    last_align_at = max(target_mtimes) if target_mtimes else last_backup_at

    helper_path = repo_dir / "sync_global_rules.py"
    helper_exists = helper_path.is_file()
    helper_in_git = False
    if helper_exists and (repo_dir / ".git").exists():
        rc_ls, ls_out, _ = run_cmd(["git", "ls-files", "--error-unmatch", "sync_global_rules.py"], cwd=repo_dir)
        if rc_ls == 0 and ls_out:
            rc_st, st_out, _ = run_cmd(["git", "status", "--porcelain=v1", "--", "sync_global_rules.py"], cwd=repo_dir, strip_output=False)
            helper_in_git = not bool(st_out.strip())

    app_extras: list[dict[str, str]] = []
    seen_extra_clients: set[str] = set()
    for t in targets:
        cid = t["client_id"]
        if cid in seen_extra_clients or t.get("preserved_local_lines", 0) <= 0:
            continue
        seen_extra_clients.add(cid)
        if cid == "antigravity":
            app_extras.append({"client": "Antigravity", "note": "额外保留「# 说人话」全文副本"})
        elif cid == "workbuddy":
            app_extras.append({"client": "WorkBuddy", "note": "保留软件自有跨项目长期记忆"})
        else:
            app_extras.append({"client": t["client_name"], "note": "保留软件本地专属内容"})

    return {
        "canonical_source": {
            "path": mask_path(str(source_path), home),
            "exists": source_exists,
            "in_git_repo": source_in_git,
            "repo_canonical_path": "rules/AGENTS.global.md",
            "repo_canonical_exists": repo_canonical.is_file(),
            "sha256_short": source_sha[:12] if source_sha else None,
            "sha256": source_sha,
            "mtime": ts_to_iso(source_path.stat().st_mtime) if source_exists else None,
            "lines": len(source_text.splitlines()) if source_exists else 0,
            "bytes": source_path.stat().st_size if source_exists else 0,
        },
        "digest": parse_global_rule_digest(source_text) if source_exists else [],
        "app_extras": app_extras,
        "sync_helper": {
            "exists": helper_exists,
            "in_git_repo": helper_in_git,
            "mtime": ts_to_iso(helper_path.stat().st_mtime) if helper_exists else None,
        },
        "targets": targets,
        "all_installed_targets_synced": all(t["synced"] for t in targets) if targets else False,
        "last_align_at": last_align_at,
        "last_backup_at": last_backup_at,
        "backup_count": len(backup_dirs),
    }


def scan_skills_and_clients(
    home: Path,
    repo_dir: Path,
    rules_info: dict[str, Any],
    automations: list[dict[str, Any]],
    codex_dir: Path,
    gemini_dir: Path,
    workbuddy_dir: Path,
    claude_dir: Path,
    cursor_dir: Path,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str]]:
    skills_root = repo_dir / "skills"
    skill_dirs = (
        sorted(p for p in skills_root.iterdir() if p.is_dir() and (p / "SKILL.md").is_file())
        if skills_root.is_dir()
        else []
    )

    # Check Antigravity skills.json
    agy_skills_json = gemini_dir / "config" / "skills.json"
    agy_mounts_repo = False
    if agy_skills_json.is_file():
        try:
            cfg = json.loads(agy_skills_json.read_text(encoding="utf-8"))
            for ent in cfg.get("entries", []):
                p_str = ent.get("path", "") if isinstance(ent, dict) else ""
                if p_str and Path(p_str).expanduser().resolve() == skills_root.resolve():
                    agy_mounts_repo = True
        except (OSError, json.JSONDecodeError):
            pass

    def check_symlink_mount(app_skills_dir: Path, source: Path) -> str:
        if not app_skills_dir.parent.exists():
            return "not_installed"
        target = app_skills_dir / source.name
        if target.is_symlink():
            try:
                if target.resolve() == source.resolve():
                    return "symlink_ok"
                return "symlink_other"
            except OSError:
                return "broken_symlink"
        if target.exists():
            return "local_copy"
        return "missing"

    skills_list: list[dict[str, Any]] = []
    for sdir in skill_dirs:
        full_hash, fcount, smtime = compute_skill_hash(sdir)
        git_state = inspect_skill_git_state(repo_dir, sdir.name)
        mounts = {
            "codex": check_symlink_mount(codex_dir / "skills", sdir),
            "antigravity": (
                "not_installed"
                if not gemini_dir.exists()
                else ("config_dir_mount" if agy_mounts_repo else check_symlink_mount(gemini_dir / "antigravity/skills", sdir))
            ),
            "workbuddy": check_symlink_mount(workbuddy_dir / "skills", sdir),
            "claude_code": check_symlink_mount(claude_dir / "skills", sdir),
            "cursor": check_symlink_mount(cursor_dir / "skills", sdir),
        }
        desc = read_skill_description(sdir)
        cat_id, cat_label = classify_skill_category(sdir.name, desc)
        skills_list.append(
            {
                "name": sdir.name,
                "description": desc,
                "category": cat_id,
                "category_label": cat_label,
                "content_sha_short": full_hash[:10],
                "content_sha": full_hash,
                "file_count": fcount,
                "mtime": smtime,
                "git_tracked": git_state["tracked"],
                "git_dirty": git_state["dirty"],
                "github_synced": git_state["synced_to_github"],
                "github_at": git_state["last_commit_at"],
                "mounts": mounts,
            }
        )

    retired_present: list[str] = []
    for app_dir in (codex_dir / "skills", workbuddy_dir / "skills", claude_dir / "skills"):
        if app_dir.is_dir():
            for rname in RETIRED_SKILLS:
                if os.path.lexists(app_dir / rname):
                    retired_present.append(mask_path(str(app_dir / rname), home))

    shared_names = {s["name"] for s in skills_list}

    # Also discover user-created device-local skills (any non-shared dir containing SKILL.md)
    # so skills created on any terminal (e.g. a Work Mac exclusive skill) appear in the unified board!
    extra_skill_dirs: dict[str, tuple[Path, dict[str, str]]] = {}
    app_skill_roots = [
        ("codex", codex_dir / "skills"),
        ("antigravity", gemini_dir / "antigravity/skills"),
        ("workbuddy", workbuddy_dir / "skills"),
        ("claude_code", claude_dir / "skills"),
        ("cursor", cursor_dir / "skills"),
    ]
    for cid, sroot in app_skill_roots:
        if not sroot.is_dir():
            continue
        for entry in sorted(sroot.iterdir()):
            if entry.name.startswith(".") or entry.name.startswith("_") or entry.name in shared_names or entry.name in RETIRED_SKILLS:
                continue
            if not (entry.is_dir() and (entry / "SKILL.md").is_file()):
                continue
            if entry.name not in extra_skill_dirs:
                extra_skill_dirs[entry.name] = (entry, {})
            extra_skill_dirs[entry.name][1][cid] = "local_only_ok"

    for sname, (sdir, present_map) in sorted(extra_skill_dirs.items()):
        full_hash, fcount, smtime = compute_skill_hash(sdir)
        mounts = {}
        for cid, cdir in (
            ("codex", codex_dir),
            ("antigravity", gemini_dir),
            ("workbuddy", workbuddy_dir),
            ("claude_code", claude_dir),
            ("cursor", cursor_dir),
        ):
            if not cdir.exists():
                mounts[cid] = "not_installed"
            else:
                mounts[cid] = present_map.get(cid, "missing")
        desc = read_skill_description(sdir)
        cat_id, cat_label = classify_skill_category(sname, desc)
        skills_list.append(
            {
                "name": sname,
                "description": desc,
                "category": cat_id,
                "category_label": cat_label,
                "content_sha_short": full_hash[:10],
                "content_sha": full_hash,
                "file_count": fcount,
                "mtime": smtime,
                "git_tracked": False,
                "git_dirty": True,
                "github_synced": False,
                "github_at": None,
                "origin": "device_local",
                "mounts": mounts,
            }
        )

    all_discovered_names = {s["name"] for s in skills_list}

    def list_local_only_skills(app_skills_dir: Path) -> list[str]:
        if not app_skills_dir.is_dir():
            return []
        result = []
        for entry in sorted(app_skills_dir.iterdir()):
            if entry.name.startswith(".") or entry.name.startswith("_"):
                continue
            if entry.name not in all_discovered_names and (entry.is_dir() or entry.is_symlink()):
                result.append(entry.name)
        return result

    targets_by_client: dict[str, list[dict[str, Any]]] = {}
    for t in rules_info["targets"]:
        targets_by_client.setdefault(t["client_id"], []).append(t)

    active_codex_autos = sum(1 for a in automations if a["source"] == "codex-automation" and a["status"] == "ACTIVE")
    paused_codex_autos = sum(1 for a in automations if a["source"] == "codex-automation" and a["status"] != "ACTIVE")

    client_defs = [
        ("codex", "Codex", codex_dir, "symlinks", codex_dir / "skills"),
        ("antigravity", "Antigravity", gemini_dir, "skills.json 目录直挂", gemini_dir / "antigravity/skills"),
        ("workbuddy", "WorkBuddy", workbuddy_dir, "symlinks", workbuddy_dir / "skills"),
        ("claude_code", "Claude Code", claude_dir, "symlinks", claude_dir / "skills"),
        ("cursor", "Cursor", cursor_dir, "rules + skills", cursor_dir / "skills"),
    ]

    clients: list[dict[str, Any]] = []
    expected_count = len(skills_list)
    for cid, cname, cdir, mount_mode, c_skills_dir in client_defs:
        installed = cdir.exists()
        c_targets = targets_by_client.get(cid, [])
        if not installed:
            rules_status = "not_installed"
            rules_label = "未安装"
            rules_sha = None
            skills_linked = 0
            skills_status = "not_installed"
            skills_label = "—"
            local_only = []
        else:
            if cid == "codex":
                in_git = rules_info["canonical_source"]["in_git_repo"]
                rules_status = "source_synced" if in_git else "source_outside_git"
                rules_label = "主文件 · 已入库" if in_git else "主文件 · 未入库"
                rules_sha = rules_info["canonical_source"]["sha256_short"]
            elif c_targets and all(t["synced"] for t in c_targets):
                rules_status = "synced"
                if len(c_targets) > 1:
                    rules_label = f"{len(c_targets)} 份文件对齐 · 保留原有记忆"
                else:
                    preserved_n = c_targets[0]["preserved_local_lines"]
                    if cid == "antigravity" and preserved_n > 0:
                        rules_label = f"已对齐 · 保留 {preserved_n} 行正文"
                    elif preserved_n > 0:
                        rules_label = f"已对齐 · 保留 {preserved_n} 行记忆"
                    else:
                        rules_label = "已对齐"
                rules_sha = rules_info["canonical_source"]["sha256_short"]
            elif c_targets:
                rules_status = "drifted"
                rules_label = "规则有差异"
                rules_sha = c_targets[0].get("sha256_short")
            else:
                rules_status = "missing"
                rules_label = "未接入规则"
                rules_sha = None

            ok_states = ("symlink_ok", "config_dir_mount")
            shared_skills_only = [s for s in skills_list if s.get("origin") != "device_local"]
            expected_count = len(shared_skills_only)
            skills_linked = sum(1 for s in shared_skills_only if s["mounts"].get(cid) in ok_states)
            if expected_count == 0:
                skills_status = "missing"
                skills_label = "仓库无技能"
            elif skills_linked == expected_count:
                skills_status = "synced"
                skills_label = f"{skills_linked}/{expected_count} 目录直挂" if cid == "antigravity" and agy_mounts_repo else f"{skills_linked}/{expected_count} 软链对齐"
            elif skills_linked > 0:
                skills_status = "partial"
                skills_label = f"{skills_linked}/{expected_count} 部分对齐"
            else:
                skills_status = "missing"
                skills_label = f"0/{expected_count} 未挂载"

            local_only = list_local_only_skills(c_skills_dir)

        clients.append(
            {
                "id": cid,
                "name": cname,
                "installed": installed,
                "config_dir": mask_path(str(cdir), home),
                "rules_status": rules_status,
                "rules_label": rules_label,
                "rules_sha_short": rules_sha,
                "rules_target_count": len(c_targets),
                "skills_mount_mode": mount_mode,
                "skills_expected": expected_count,
                "skills_linked": skills_linked,
                "skills_status": skills_status,
                "skills_label": skills_label,
                "local_only_skills": local_only,
                "automations_active": active_codex_autos if cid == "codex" else 0,
                "automations_paused": paused_codex_autos if cid == "codex" else 0,
            }
        )

    return clients, skills_list, retired_present


def scan_automations(home: Path, codex_dir: Path) -> list[dict[str, Any]]:
    """Allowlist-only sanitized scan of Codex automations + relevant macOS LaunchAgents."""
    run_times: dict[str, dict[str, str | None]] = {}
    codex_db = codex_dir / "sqlite" / "codex.db"
    if codex_db.is_file():
        try:
            conn = sqlite3.connect(f"file:{codex_db}?mode=ro", uri=True, timeout=1.5)
            rows = conn.execute(
                "SELECT id, status, last_run_at, next_run_at FROM automations"
            ).fetchall()
            for aid, db_status, last_ms, next_ms in rows:
                run_times[str(aid)] = {
                    "db_status": str(db_status) if db_status else None,
                    "last_run_at": ts_to_iso(last_ms, is_ms=True),
                    "next_run_at": ts_to_iso(next_ms, is_ms=True),
                }
            conn.close()
        except sqlite3.Error:
            pass

    items: list[dict[str, Any]] = []
    auto_root = codex_dir / "automations"
    if auto_root.is_dir():
        for entry in sorted(auto_root.iterdir()):
            toml_path = entry / "automation.toml"
            if not toml_path.is_file():
                continue
            try:
                data = tomllib.loads(toml_path.read_text(encoding="utf-8"))
            except (OSError, tomllib.TOMLDecodeError):
                continue

            aid = str(data.get("id") or entry.name)
            raw_name = str(data.get("name") or aid)
            raw_prompt = str(data.get("prompt") or "")
            raw_cwds = data.get("cwds") or []
            if isinstance(raw_cwds, str):
                raw_cwds = [raw_cwds]
            masked_cwds = [mask_path(str(c), home) for c in raw_cwds if c]

            # Extract referenced GitHub repos & local paths from prompt WITHOUT ever storing the prompt!
            repo_matches = sorted(
                set(
                    re.findall(
                        r"\b([A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{2,64})\b",
                        raw_prompt,
                    )
                )
            )
            # Filter out obvious filesystem subpaths & file names (e.g. data/foo.csv, scripts/lib)
            path_prefixes = {
                "Users", "Desktop", "Documents", "Library", "Applications", "usr", "bin",
                "scripts", "docs", "tools", "skills", "state", "logs", "work", "local", "share",
                "data", "src", "public", "dist", "build", "tests", "assets", "references", "examples",
                "origin", "upstream", "refs", "heads", "remotes", "tags",
                "Daily", "ConnectDots", "Agents", "codex", "gemini", "workbuddy", "longform-reader",
                "stay-aware", "codex-maintenance", "codex-workbuddy-skills",
            }
            file_ext_re = re.compile(
                r"\.(?:csv|tsv|json|jsonl|md|txt|py|mjs|js|ts|tsx|jsx|sh|zsh|toml|ya?ml|log|html|css|svg|png|jpe?g|pdf|plist|db|sqlite)$",
                re.IGNORECASE,
            )
            gh_repos = sorted(
                set(
                    r.removesuffix(".git")
                    for r in repo_matches
                    if r.split("/")[0] not in path_prefixes
                    and not file_ext_re.search(r)
                    and not r.startswith("gpt-")
                    and not re.match(r"^\d", r)
                    and (
                        "github" in raw_prompt.lower()
                        or "git push" in raw_prompt.lower()
                        or "远端" in raw_prompt
                        or r.startswith("lukecao")
                    )
                )
            )
            # Extract sanitized tilde targets mentioned in prompt if cwds empty
            extra_targets: list[str] = []
            for p_match in re.findall(r"(?:~/|/Users/[^/\s]+/)[A-Za-z0-9._/\-\u4e00-\u9fff]+", raw_prompt):
                cleaned_p = mask_path(p_match.rstrip(".,;:)`'\""), home)
                # Keep top 3 path segments for concise metadata
                segs = cleaned_p.split("/")
                compact = "/".join(segs[:4]) if len(segs) > 4 else cleaned_p
                if compact not in masked_cwds and compact not in extra_targets:
                    extra_targets.append(compact)

            targets = (masked_cwds + extra_targets)[:3]
            prompt_lower = raw_prompt.lower()
            syncs_github = (
                bool(gh_repos)
                or any(kw in prompt_lower for kw in ("git push", "github", "origin/main", "远端仓库", "fetch 远端"))
            ) and not ("没有 github" in prompt_lower)

            category, category_label = classify_automation(raw_name, raw_prompt, targets, gh_repos)
            rt = run_times.get(aid, {})
            status = str(rt.get("db_status") or data.get("status") or "UNKNOWN").upper()
            rrule = data.get("rrule")

            clean_name = scrub_secret_text(raw_name)
            short_name, short_desc = simplify_automation_display(aid, clean_name, category, gh_repos, syncs_github)

            rrule_str = str(rrule) if rrule else ""
            is_one_time = "COUNT=1" in rrule_str.upper()

            items.append(
                {
                    "id": aid,
                    "agent": "codex",
                    "agent_label": "Codex",
                    "source": "codex-automation",
                    "source_label": "Codex 定时任务",
                    "name": clean_name,
                    "short_name": short_name,
                    "short_desc": short_desc,
                    "status": status,
                    "one_time": is_one_time,
                    "kind": str(data.get("kind") or "cron"),
                    "schedule_raw": rrule_str,
                    "schedule_human": parse_rrule_human(rrule_str or None),
                    "category": category,
                    "category_label": category_label,
                    "targets": targets,
                    "repos": gh_repos[:4],
                    "syncs_github": syncs_github,
                    "last_run_at": rt.get("last_run_at"),
                    "next_run_at": rt.get("next_run_at"),
                }
            )

    # Scan Antigravity sidecars / scheduled automations (~/.gemini/config/sidecars)
    ag_sidecars = home / ".gemini/config/sidecars"
    ag_cfg_path = home / ".gemini/config/config.json"
    ag_enabled_map: dict[str, bool] = {}
    if ag_cfg_path.is_file():
        try:
            ag_cfg = json.loads(ag_cfg_path.read_text(encoding="utf-8"))
            for sk, sv in (ag_cfg.get("sidecars") or {}).items():
                if isinstance(sv, dict) and "enabled" in sv:
                    ag_enabled_map[str(sk)] = bool(sv["enabled"])
        except (OSError, json.JSONDecodeError):
            pass

    if ag_sidecars.is_dir():
        for sdir in sorted(ag_sidecars.iterdir()):
            sc_json = sdir / "sidecar.json"
            if not sc_json.is_file():
                continue
            try:
                sc = json.loads(sc_json.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            sid = sdir.name
            dname = scrub_secret_text(str(sc.get("display_name") or sid))
            raw_desc = scrub_secret_text(str(sc.get("description") or "Antigravity 后台自动化任务"))
            short_desc = raw_desc.split("。")[0].strip()
            if len(short_desc) > 48:
                cleaned_desc = re.sub(r"\s*[（(][^）)]{1,40}[）)]", " ", short_desc).strip()
                cleaned_desc = re.sub(r"\s{2,}", " ", cleaned_desc)
                first_clause = cleaned_desc.split("，")[0].split("；")[0].strip()
                if 10 <= len(first_clause) <= 72:
                    short_desc = first_clause
                elif len(cleaned_desc) <= 72:
                    short_desc = cleaned_desc
                else:
                    short_desc = cleaned_desc[:70].rstrip("，、；：和与及的 ") + "…"
            args_list = sc.get("args") or []
            is_sched = sc.get("builtin") == "schedule"
            cron_expr = str(args_list[0]) if is_sched and args_list else ""
            if is_sched and cron_expr:
                sched_human = parse_cron_human(cron_expr)
            else:
                sched_human = "常驻实时监听"
            enabled = ag_enabled_map.get(sid, True)
            ev_dir = home / ".gemini/antigravity/sidecar_data" / sid / "events"
            last_run_at = None
            if ev_dir.is_dir():
                evs = sorted(ev_dir.iterdir(), key=lambda x: x.stat().st_mtime)
                if evs:
                    last_run_at = ts_to_iso(evs[-1].stat().st_mtime)
            ws_uris = ((sc.get("agent_permissions") or {}).get("workspace_uris") or [])
            ag_targets = [mask_path(str(u).replace("file://", ""), home) for u in ws_uris][:2]
            full_blob = (raw_desc + " " + " ".join(str(x) for x in args_list)).lower()
            ag_syncs_gh = bool(
                any(kw in full_blob for kw in ("发布", "git push", "github", "sync-ledger", "sync_daily.py", "publish_ledger"))
                and not any(neg in full_blob for neg in ("不向 github 推送", "不推送", "仅本地"))
            )
            items.append(
                {
                    "id": f"antigravity:{sid}",
                    "agent": "antigravity",
                    "agent_label": "Antigravity",
                    "source": "antigravity-sidecar",
                    "source_label": "Antigravity 自动化",
                    "name": dname,
                    "short_name": dname,
                    "short_desc": short_desc,
                    "status": "ACTIVE" if enabled else "PAUSED",
                    "kind": "schedule" if is_sched else "daemon",
                    "schedule_raw": cron_expr,
                    "schedule_human": sched_human,
                    "category": "production",
                    "category_label": "业务生产与发布",
                    "targets": ag_targets,
                    "repos": [],
                    "syncs_github": ag_syncs_gh,
                    "last_run_at": last_run_at,
                    "next_run_at": None,
                }
            )

    # Scan WorkBuddy automations.db (read-only)
    wb_auto_db = home / "Library/Application Support/WorkBuddy/automations/automations.db"
    if wb_auto_db.is_file():
        try:
            conn = sqlite3.connect(f"file:{wb_auto_db}?mode=ro", uri=True, timeout=1.5)
            rows = conn.execute(
                "SELECT id, name, status, rrule, last_run_at, next_run_at, cwds FROM automations"
            ).fetchall()
            conn.close()
            for aid, wname, wstatus, wrrule, wlast, wnext, wcwds in rows:
                clean_wname = scrub_secret_text(str(wname or aid))
                items.append(
                    {
                        "id": f"workbuddy:{aid}",
                        "agent": "workbuddy",
                        "agent_label": "WorkBuddy",
                        "source": "workbuddy-automation",
                        "source_label": "WorkBuddy 定时任务",
                        "name": clean_wname,
                        "short_name": clean_wname[:16],
                        "short_desc": "WorkBuddy 自动执行任务",
                        "status": str(wstatus or "ACTIVE").upper(),
                        "kind": "cron",
                        "schedule_raw": str(wrrule or ""),
                        "schedule_human": parse_rrule_human(str(wrrule) if wrrule else None),
                        "category": "production",
                        "category_label": "WorkBuddy 自动化",
                        "targets": [mask_path(str(wcwds), home)] if wcwds else [],
                        "repos": [],
                        "syncs_github": False,
                        "last_run_at": ts_to_iso(wlast, is_ms=True) if isinstance(wlast, (int, float)) else None,
                        "next_run_at": ts_to_iso(wnext, is_ms=True) if isinstance(wnext, (int, float)) else None,
                    }
                )
        except sqlite3.Error:
            pass

    # Scan user LaunchAgents strictly filtered to user AI/workflow labels (skip vendor auto-updaters)
    la_dir = home / "Library/LaunchAgents"
    vendor_skip_prefixes = ("com.apple.", "com.google.", "com.microsoft.", "com.adobe.", "com.openai.atlas.update")
    if la_dir.is_dir():
        for plist_path in sorted(la_dir.glob("*.plist")):
            lname = plist_path.name.lower()
            if any(lname.startswith(p) for p in vendor_skip_prefixes):
                continue
            if not any(k in lname for k in ("codex", "tidewatch", "agent", "claude", "workbuddy", "skills", "sync")):
                continue
            try:
                with open(plist_path, "rb") as fh:
                    pl = plistlib.load(fh)
            except Exception:
                continue
            label = str(pl.get("Label") or plist_path.stem)
            disabled = bool(pl.get("Disabled", False))
            interval = pl.get("StartInterval")
            cal = pl.get("StartCalendarInterval")
            if isinstance(interval, int):
                if interval >= 3600 and interval % 3600 == 0:
                    sched = f"每 {interval // 3600} 小时"
                else:
                    sched = f"每 {interval} 秒"
                sched_raw = f"StartInterval={interval}"
            elif isinstance(cal, dict):
                h = cal.get("Hour", "*")
                m = cal.get("Minute", 0)
                sched = f"每天 {int(h):02d}:{int(m):02d}" if isinstance(h, int) else "按日历触发"
                sched_raw = json.dumps(cal, ensure_ascii=False)
            elif pl.get("RunAtLoad"):
                sched = "登录时常驻启动"
                sched_raw = "RunAtLoad=true"
            else:
                sched = "事件触发"
                sched_raw = ""
            prog_args = pl.get("ProgramArguments") or []
            la_targets = [
                mask_path(str(a), home)
                for a in prog_args
                if isinstance(a, str) and (str(home) in a or a.startswith("/Users/"))
            ][:2]
            la_short_map = {
                "com.codex.tidewatch.daily-ripple-catchup": ("日报补跑守护", "开机后补跑未完成的日报任务"),
                "com.codex.tidewatch.weekly-scan-catchup": ("周报补跑守护", "开机后补跑未完成的周度扫描"),
                "com.tidewatch.topic-research": ("专题研究守护", "常驻响应 TideWatch 专题深度研究"),
            }
            la_short, la_desc = la_short_map.get(label, (label.split(".")[-1], "macOS 系统后台定时任务"))
            items.append(
                {
                    "id": label,
                    "agent": "macos",
                    "agent_label": "macOS 后台",
                    "source": "macos-launchagent",
                    "source_label": "macOS LaunchAgent",
                    "name": label,
                    "short_name": la_short,
                    "short_desc": la_desc,
                    "status": "PAUSED" if disabled else "ACTIVE",
                    "kind": "launchd",
                    "schedule_raw": sched_raw,
                    "schedule_human": sched,
                    "category": "production" if "tidewatch" in lname else "maintenance",
                    "category_label": "系统级守护任务",
                    "targets": la_targets,
                    "repos": [],
                    "syncs_github": False,
                    "last_run_at": None,
                    "next_run_at": None,
                }
            )

    # Sort: ACTIVE first, grouped cleanly by Agent (Codex -> Antigravity -> WorkBuddy -> macOS), then sync/maintenance first
    agent_order = {"codex": 0, "antigravity": 1, "workbuddy": 2, "macos": 3}
    cat_order = {"sync": 0, "maintenance": 1, "production": 2, "research": 3}
    items.sort(
        key=lambda x: (
            0 if x["status"] == "ACTIVE" else 1,
            agent_order.get(x.get("agent", "codex"), 9),
            cat_order.get(x["category"], 9),
            x["short_name"],
        )
    )
    return items


def fmt_cn_dt(iso: str | None) -> str:
    if not iso:
        return "未知时间"
    m = re.match(r"^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})", iso)
    return f"{m.group(1)} {m.group(2)}" if m else iso


def build_drifts(
    repo: dict[str, Any],
    rules: dict[str, Any],
    clients: list[dict[str, Any]],
    retired_present: list[str],
    automations: list[dict[str, Any]],
    remote_devices_count: int,
) -> list[dict[str, Any]]:
    drifts: list[dict[str, Any]] = []

    for uf in repo.get("untracked_files", []):
        drifts.append(
            {
                "id": f"untracked-{uf['path']}",
                "severity": "high",
                "category": "git_untracked",
                "title": f"{uf['path']} 还没提交进 GitHub 私有库",
                "detail": (
                    f"这份文件最后改于 {fmt_cn_dt(uf.get('mtime'))}（{uf.get('size_bytes', 0):,} 字节），"
                    "现在只留在你这台电脑上。其他电脑拉取仓库后不会得到这个同步脚本。"
                ),
                "path": f"{repo['local_path']}/{uf['path']}",
                "recommended_action": "确认内容后提交并推送到 GitHub",
            }
        )

    for mf in repo.get("modified_files", []) + repo.get("staged_files", []):
        drifts.append(
            {
                "id": f"modified-{mf['path']}",
                "severity": "medium",
                "category": "git_modified",
                "title": f"{mf['path']} 有改完还没推送的内容",
                "detail": f"Git 状态为 {mf.get('code')}，需要确认是否要同步给其他电脑。",
                "path": f"{repo['local_path']}/{mf['path']}",
                "recommended_action": "查看修改内容后再决定提交或保留",
            }
        )

    src = rules["canonical_source"]
    if src["exists"] and not src["in_git_repo"]:
        drifts.append(
            {
                "id": "rules-source-outside-git",
                "severity": "high",
                "category": "cross_device_gap",
                "title": "全局规则主文件 ~/.codex/AGENTS.md 不在仓库里",
                "detail": (
                    f"这份规则最后改于 {fmt_cn_dt(src.get('mtime'))}（版本 {src.get('sha256_short')}），"
                    "目前只在本机同步给了 Antigravity 和 WorkBuddy。因为仓库里没有这份文件，公司电脑拿不到你的最新规则。"
                ),
                "path": src["path"],
                "recommended_action": "在仓库里新增 rules/AGENTS.global.md，再用三版本比对安全双向同步",
            }
        )

    for t in rules["targets"]:
        if not t["synced"]:
            drifts.append(
                {
                    "id": f"rule-drift-{t['client_id']}-{t['path']}",
                    "severity": "high",
                    "category": "local_rule_drift",
                    "title": f"{t['client_name']} 的规则文件与本机真源不一致",
                    "detail": t.get("note") or "目标文件落后或缺少同步标记区块。",
                    "path": t["path"],
                    "recommended_action": "运行 sync_global_rules.py 执行无损局部对齐",
                }
            )

    for c in clients:
        if c["installed"] and c["skills_status"] in ("partial", "missing"):
            drifts.append(
                {
                    "id": f"skills-drift-{c['id']}",
                    "severity": "medium",
                    "category": "local_skills_drift",
                    "title": f"{c['name']} 共享技能未完全挂载（{c['skills_label']}）",
                    "detail": f"当前已挂载 {c['skills_linked']}/{c['skills_expected']} 项共享技能。",
                    "path": c["config_dir"],
                    "recommended_action": "运行 install.py 补齐软链或检查 skills.json",
                }
            )

    if retired_present:
        drifts.append(
            {
                "id": "retired-skills-present",
                "severity": "medium",
                "category": "retired_skills",
                "title": f"发现 {len(retired_present)} 处已退役旧技能残留",
                "detail": "残留路径：" + "、".join(retired_present),
                "path": retired_present[0],
                "recommended_action": "运行 install.py 备份并移出退役技能",
            }
        )

    stale_days = repo.get("stale_days")
    if isinstance(stale_days, int) and stale_days >= 14:
        sync_auto = next((a for a in automations if a["id"] == "sync-agent-rules"), None)
        extra = ""
        if sync_auto and not sync_auto["syncs_github"]:
            extra = "另外，每天 09:00 跑的 sync-agent-rules 只检查本机，不会拉取或推送 GitHub。"
        drifts.append(
            {
                "id": "remote-stale",
                "severity": "medium",
                "category": "remote_stale",
                "title": f"GitHub 仓库已有 {stale_days} 天没更新",
                "detail": (
                    f"远端最新一次提交还停在 {fmt_cn_dt(repo.get('head_committed_at'))}（{repo.get('head_sha')}）。{extra}"
                ),
                "path": f"{repo['name']} ({repo['remote_ref']})",
                "recommended_action": "确认文件变动后推送到 GitHub，并给每日同步任务加上远端检查和状态上报",
            }
        )

    if not repo.get("ledger_branch_exists") and remote_devices_count == 0:
        drifts.append(
            {
                "id": "ledger-not-initialized",
                "severity": "info",
                "category": "multi_device_setup",
                "title": "还没建立多电脑状态记录，现在看不到公司电脑",
                "detail": (
                    "看板目前只能扫你面前的这台 Mac，看不到公司电脑的规则版本、装了哪些软件和配了哪些定时任务。"
                    "建好单独的 sync-ledger 分支后，每台电脑只写自己的状态文件，两边互不打架。"
                ),
                "path": f"{repo['name']} -> sync-ledger:devices/<device-id>.json",
                "recommended_action": "确认方案后建好状态分支，两台电脑各上报一次即可同屏看到",
            }
        )

    return drifts


def normalize_remote_snapshot(snap: dict[str, Any]) -> dict[str, Any]:
    """Normalize a remote device JSON (compact or full schema) so multi-device merge works uniformly."""
    dev = snap.setdefault("device", {})
    dev["source_kind"] = "remote_ledger"
    dev["is_demo"] = False
    dev.setdefault("display_name", dev.get("id", "远端电脑"))
    dev.setdefault("platform", "macOS")

    snap.setdefault("timestamps", {})
    rules = snap.setdefault("rules", {})
    if "canonical_source" not in rules:
        rules["canonical_source"] = {
            "sha256_short": rules.get("source_sha256_short"),
            "mtime": rules.get("source_mtime"),
            "in_git_repo": bool(rules.get("source_in_git_repo", False)),
        }
    rules.setdefault("sync_helper", {"exists": bool(rules.get("sync_helper_installed", False)), "mtime": rules.get("sync_helper_mtime")})

    # Normalize installed client apps list FIRST so skill mount inference knows installed clients
    if "clients" not in snap or not isinstance(snap.get("clients"), list):
        app_ids = rules.get("apps")
        if isinstance(app_ids, dict):
            snap["clients"] = [
                {"id": k, "name": k, "installed": bool(v), "rules_status": "synced" if v else "not_installed"}
                for k, v in app_ids.items()
            ]
        elif isinstance(app_ids, list):
            snap["clients"] = [{"id": str(k), "name": str(k), "installed": True, "rules_status": "synced"} for k in app_ids]
        else:
            snap["clients"] = [
                {"id": "codex", "name": "Codex", "installed": True, "rules_status": "synced"},
                {"id": "antigravity", "name": "Antigravity", "installed": True, "rules_status": "synced"},
            ]

    installed_client_ids = [
        str(c["id"]).lower()
        for c in snap["clients"]
        if isinstance(c, dict) and c.get("installed") and c.get("id")
    ]

    norm_skills = []
    for s in snap.get("skills", []):
        if isinstance(s, dict) and s.get("name"):
            raw_mounts = s.get("mounts")
            if not isinstance(raw_mounts, dict):
                if isinstance(s.get("apps"), list):
                    apps_set = {str(a).lower() for a in s["apps"]}
                    raw_mounts = {
                        cid: ("symlink_ok" if cid in apps_set else "missing")
                        for cid in installed_client_ids
                    }
                    for a in apps_set:
                        raw_mounts.setdefault(a, "symlink_ok")
                else:
                    raw_mounts = {}
            cat = s.get("category")
            cat_label = s.get("category_label")
            scope = s.get("scope")
            if not scope:
                scope = "work_only" if (cat == "ant_work" or cat_label == "蚂蚁专属") else "shared"
            norm_skills.append(
                {
                    "name": s["name"],
                    "description": s.get("description", ""),
                    "category": cat,
                    "category_label": cat_label,
                    "scope": scope,
                    "origin": s.get("origin"),
                    "content_sha_short": s.get("content_sha_short") or s.get("sha"),
                    "mtime": s.get("mtime"),
                    "github_synced": bool(s.get("github_synced", False)),
                    "github_at": s.get("github_at"),
                    "installed": s.get("installed", True),
                    "mounts": raw_mounts,
                }
            )
    snap["skills"] = norm_skills

    norm_autos = []
    for a in snap.get("automations", []):
        if isinstance(a, dict) and (a.get("id") or a.get("name")):
            aid = str(a.get("id") or a.get("name"))
            name = str(a.get("name") or aid)
            norm_autos.append(
                {
                    "id": aid,
                    "agent": a.get("agent", "codex"),
                    "agent_label": a.get("agent_label") or {"codex": "Codex", "antigravity": "Antigravity", "workbuddy": "WorkBuddy", "macos": "macOS 后台"}.get(a.get("agent", "codex"), "Codex"),
                    "source": a.get("source", "codex-automation"),
                    "name": name,
                    "short_name": a.get("short_name") or name,
                    "short_desc": a.get("short_desc") or a.get("description") or "",
                    "status": str(a.get("status", "ACTIVE")).upper(),
                    "one_time": bool(a.get("one_time", False)),
                    "schedule_human": a.get("schedule_human") or a.get("schedule") or "—",
                    "category": a.get("category", "sync"),
                    "category_label": a.get("category_label", "同步与维护"),
                    "targets": a.get("targets", []),
                    "repos": a.get("repos", []),
                    "syncs_github": bool(a.get("syncs_github", False)),
                    "last_run_at": a.get("last_run_at"),
                    "next_run_at": a.get("next_run_at"),
                }
            )
    snap["automations"] = norm_autos
    return snap


def read_remote_ledger_devices(repo_dir: Path, local_device_id: str, *, fetch_ledger: bool = False) -> list[dict[str, Any]]:
    """Read remote device snapshots from origin/sync-ledger (if branch exists) without mutating working tree."""
    if not (repo_dir / ".git").exists():
        return []
    if fetch_ledger:
        run_cmd(
            ["git", "fetch", "--no-tags", "origin", "refs/heads/sync-ledger:refs/remotes/origin/sync-ledger"],
            cwd=repo_dir,
            timeout=5.0,
        )
    rc, ref_ok, _ = run_cmd(["git", "rev-parse", "--verify", "refs/remotes/origin/sync-ledger"], cwd=repo_dir)
    if rc != 0 or not ref_ok:
        return []
    rc_ls, tree_out, _ = run_cmd(
        ["git", "ls-tree", "-r", "--name-only", "origin/sync-ledger", "devices"],
        cwd=repo_dir,
    )
    if rc_ls != 0 or not tree_out:
        return []
    devices: list[dict[str, Any]] = []
    for rel_path in sorted(tree_out.splitlines()):
        if not rel_path.endswith(".json"):
            continue
        rc_cat, body, _ = run_cmd(["git", "show", f"origin/sync-ledger:{rel_path}"], cwd=repo_dir)
        if rc_cat != 0 or not body:
            continue
        try:
            snap = json.loads(body)
        except json.JSONDecodeError:
            continue
        if not isinstance(snap, dict) or not isinstance(snap.get("device"), dict):
            continue
        if snap["device"].get("id") == local_device_id:
            continue
        devices.append(normalize_remote_snapshot(snap))
    return devices


def build_demo_company_device(local_snap: dict[str, Any]) -> dict[str, Any]:
    """Explicitly labeled demo snapshot to let user inspect 2-device comparison UX before pushing to GitHub."""
    skills_demo = []
    for s in local_snap["skills"]:
        is_missing_on_company = not s.get("github_synced", True)
        is_older = s["name"] == "plain-speak"
        skills_demo.append(
            {
                "name": s["name"],
                "description": s.get("description", ""),
                "content_sha_short": (
                    None
                    if is_missing_on_company
                    else ("9c41a02e11" if is_older else s["content_sha_short"])
                ),
                "file_count": 0 if is_missing_on_company else s["file_count"],
                "mtime": (
                    None
                    if is_missing_on_company
                    else ("2026-10-05T15:22:00+08:00" if is_older else (s.get("github_at") or s["mtime"]))
                ),
                "installed": not is_missing_on_company,
                "mounts": {
                    "codex": "missing" if is_missing_on_company else "symlink_ok",
                    "antigravity": "missing" if is_missing_on_company else "config_dir_mount",
                    "workbuddy": "missing" if is_missing_on_company else "symlink_ok",
                    "claude_code": "missing" if is_missing_on_company else "symlink_ok",
                    "cursor": "not_installed",
                },
            }
        )

    return {
        "schema_version": "1.0",
        "device": {
            "id": "company-macbook-pro-demo",
            "display_name": "公司 MacBook Pro（示例预览）",
            "hostname_slug": "Company-MacBook-Pro",
            "platform": "macOS · arm64",
            "source_kind": "demo_preview",
            "is_demo": True,
        },
        "timestamps": {
            "scanned_at": "2026-12-07T18:10:00+08:00",
            "last_local_rules_align_at": "2026-11-18T10:15:00+08:00",
            "last_local_check_run_at": "2026-12-07T09:05:00+08:00",
            "last_rules_source_edit_at": "2026-11-18T10:12:00+08:00",
            "last_repo_commit_at": "2026-10-14T23:37:44+08:00",
            "last_remote_sync_at": "2026-12-05T19:00:00+08:00",
            "last_ledger_report_at": "2026-12-07T18:10:00+08:00",
        },
        "repo": {
            "name": local_snap["repo"]["name"],
            "local_path": "~/.local/share/codex-workbuddy-skills",
            "exists": True,
            "branch": "main",
            "head_sha": "ff2773b",
            "head_subject": "Clarify event facts must precede news explanations",
            "head_committed_at": "2026-10-14T23:37:44+08:00",
            "remote_ref": "origin/main",
            "remote_sha": "ff2773b",
            "remote_checked_live": False,
            "ahead": 0,
            "behind": 0,
            "stale_days": local_snap["repo"].get("stale_days", 54),
            "ledger_branch_exists": True,
            "untracked_files": [],
            "modified_files": [],
            "staged_files": [],
        },
        "rules": {
            "canonical_source": {
                "path": "~/.codex/AGENTS.md",
                "exists": True,
                "in_git_repo": False,
                "repo_canonical_path": "rules/AGENTS.global.md",
                "repo_canonical_exists": False,
                "sha256_short": "7d3e91a40b22",
                "mtime": "2026-11-18T10:12:00+08:00",
                "lines": 13,
                "bytes": 3120,
            },
            "targets": [],
            "all_installed_targets_synced": False,
            "last_align_at": "2026-11-18T10:15:00+08:00",
            "last_backup_at": None,
            "backup_count": 0,
        },
        "clients": [
            {
                "id": "codex",
                "name": "Codex",
                "installed": True,
                "config_dir": "~/.codex",
                "rules_status": "drifted",
                "rules_label": "旧版 7d3e91a4（落后本机）",
                "rules_sha_short": "7d3e91a40b22",
                "skills_expected": len(skills_demo),
                "skills_linked": len(skills_demo),
                "skills_status": "synced",
                "skills_label": f"{len(skills_demo)}/{len(skills_demo)} 软链对齐",
                "local_only_skills": [],
                "automations_active": 3,
                "automations_paused": 1,
            },
            {
                "id": "antigravity",
                "name": "Antigravity",
                "installed": True,
                "config_dir": "~/.gemini",
                "rules_status": "drifted",
                "rules_label": "缺 sync_global_rules.py",
                "rules_sha_short": "5a19f08c1120",
                "skills_expected": len(skills_demo),
                "skills_linked": len(skills_demo),
                "skills_status": "synced",
                "skills_label": f"{len(skills_demo)}/{len(skills_demo)} 目录直挂",
                "local_only_skills": [],
                "automations_active": 0,
                "automations_paused": 0,
            },
            {
                "id": "workbuddy",
                "name": "WorkBuddy",
                "installed": True,
                "config_dir": "~/.workbuddy",
                "rules_status": "missing",
                "rules_label": "未注入标记区块",
                "rules_sha_short": None,
                "skills_expected": len(skills_demo),
                "skills_linked": len(skills_demo),
                "skills_status": "synced",
                "skills_label": f"{len(skills_demo)}/{len(skills_demo)} 软链对齐",
                "local_only_skills": [],
                "automations_active": 0,
                "automations_paused": 0,
            },
            {
                "id": "claude_code",
                "name": "Claude Code",
                "installed": True,
                "config_dir": "~/.claude",
                "rules_status": "missing",
                "rules_label": "未接入全局规则",
                "rules_sha_short": None,
                "skills_expected": len(skills_demo),
                "skills_linked": len(skills_demo),
                "skills_status": "synced",
                "skills_label": f"{len(skills_demo)}/{len(skills_demo)} 软链对齐",
                "local_only_skills": [],
                "automations_active": 0,
                "automations_paused": 0,
            },
            {
                "id": "cursor",
                "name": "Cursor",
                "installed": False,
                "config_dir": "~/.cursor",
                "rules_status": "not_installed",
                "rules_label": "未安装",
                "rules_sha_short": None,
                "skills_expected": len(skills_demo),
                "skills_linked": 0,
                "skills_status": "not_installed",
                "skills_label": "—",
                "local_only_skills": [],
                "automations_active": 0,
                "automations_paused": 0,
            },
        ],
        "skills": skills_demo,
        "retired_skills_present": [],
        "drifts": [
            {
                "id": "demo-rules-old",
                "severity": "high",
                "category": "cross_device_drift",
                "title": "全局规则仍停在 11-18 旧版（7d3e91a4）",
                "detail": "与家用 Mac 的 12-02 版本（0a5757f7）不一致。",
                "path": "~/.codex/AGENTS.md",
                "recommended_action": "拉取最新 main 并运行无损局部同步",
            },
            {
                "id": "demo-missing-script",
                "severity": "high",
                "category": "missing_script",
                "title": "缺少 sync_global_rules.py（因家用 Mac 尚未入库推送）",
                "detail": "公司 Mac 无法自动对齐 Antigravity 与 WorkBuddy 全局规则。",
                "path": "~/.local/share/codex-workbuddy-skills/sync_global_rules.py",
                "recommended_action": "家用 Mac 提交推送后，公司 Mac 执行 git pull",
            },
        ],
        "automations": [
            {
                "id": "company-weekly-skills-push",
                "source": "codex-automation",
                "source_label": "Codex 定时任务",
                "name": "每周五检查个人技能与规则同步至 GitHub",
                "short_name": "同步技能与规则",
                "short_desc": "检查技能与规则改动并推送到 GitHub",
                "status": "ACTIVE",
                "kind": "cron",
                "schedule_raw": "FREQ=WEEKLY;BYDAY=FR;BYHOUR=18;BYMINUTE=0",
                "schedule_human": "每周五 18:00",
                "category": "sync",
                "category_label": "规则与技能同步",
                "targets": ["~/.local/share/codex-workbuddy-skills"],
                "repos": ["lukecao7/codex-workbuddy-skills"],
                "syncs_github": True,
                "last_run_at": "2026-12-05T18:02:14+08:00",
                "next_run_at": "2026-12-12T18:00:00+08:00",
            },
            {
                "id": "automation-10",
                "source": "codex-automation",
                "source_label": "Codex 定时任务",
                "name": "每周同步长文伴读和别刷忘了",
                "short_name": "同步开源小工具",
                "short_desc": "把长文伴读、别刷忘了推送到 GitHub 公开库",
                "status": "PAUSED",
                "kind": "heartbeat",
                "schedule_raw": "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0",
                "schedule_human": "每周一 09:00",
                "category": "sync",
                "category_label": "跨端仓库同步",
                "targets": ["~/Desktop/lifetools"],
                "repos": ["lukecao7/luke-tools"],
                "syncs_github": True,
                "last_run_at": "2026-11-23T09:01:12+08:00",
                "next_run_at": None,
            },
            {
                "id": "company-work-notes-backup",
                "source": "codex-automation",
                "source_label": "Codex 定时任务",
                "name": "每周自动归档个人工作流脚本",
                "short_name": "归档工作流脚本",
                "short_desc": "每周自动整理个人维护脚本",
                "status": "ACTIVE",
                "kind": "cron",
                "schedule_raw": "FREQ=WEEKLY;BYDAY=TH;BYHOUR=17;BYMINUTE=30",
                "schedule_human": "每周四 17:30",
                "category": "maintenance",
                "category_label": "本机清理与维护",
                "targets": ["~/.local/share/codex-maintenance"],
                "repos": [],
                "syncs_github": False,
                "last_run_at": "2026-12-04T17:31:08+08:00",
                "next_run_at": "2026-12-11T17:30:00+08:00",
            },
        ],
    }


def read_origin_main_baselines(repo_dir: Path) -> dict[str, Any]:
    """Compute authoritative content hashes and commit timestamps from origin/main (fallback HEAD)."""
    result: dict[str, Any] = {"ref": None, "skills": {}, "rules": None}
    if not (repo_dir / ".git").exists():
        return result
    ref = None
    for candidate in ("origin/main", "HEAD"):
        rc, _, _ = run_cmd(["git", "rev-parse", "--verify", candidate], cwd=repo_dir)
        if rc == 0:
            ref = candidate
            break
    if not ref:
        return result
    result["ref"] = ref

    # Authoritative skills hashes & commit dates from origin/main:skills/<name>
    rc_ls, ls_out, _ = run_cmd(["git", "ls-tree", "-r", ref, "skills"], cwd=repo_dir)
    if rc_ls == 0 and ls_out:
        by_skill: dict[str, list[tuple[str, str]]] = {}
        for line in ls_out.splitlines():
            if "\t" not in line:
                continue
            meta, path_str = line.split("\t", 1)
            parts = meta.split()
            if len(parts) < 3 or parts[1] != "blob":
                continue
            oid = parts[2]
            rel_parts = Path(path_str).parts
            if len(rel_parts) < 3 or rel_parts[0] != "skills":
                continue
            sname = rel_parts[1]
            if sname in RETIRED_SKILLS or sname.startswith("."):
                continue
            inner_rel = Path(*rel_parts[2:])
            if any(p in LOCAL_ONLY_DIRS for p in inner_rel.parts) or inner_rel.suffix in (".pyc", ".pyo", ".bak"):
                continue
            by_skill.setdefault(sname, []).append((str(inner_rel).replace("\\", "/"), oid))

        for sname, entries in sorted(by_skill.items()):
            entries.sort(key=lambda x: Path(x[0]).parts)
            hasher = hashlib.sha256()
            for rel_str, oid in entries:
                proc = subprocess.run(
                    ["git", "cat-file", "blob", oid],
                    cwd=str(repo_dir),
                    capture_output=True,
                    timeout=5.0,
                )
                if proc.returncode != 0:
                    continue
                hasher.update(rel_str.encode("utf-8"))
                hasher.update(b"\x00")
                hasher.update(proc.stdout)
                hasher.update(b"\x00")
            _, commit_at, _ = run_cmd(
                ["git", "log", "-1", "--format=%cI", ref, "--", f"skills/{sname}"],
                cwd=repo_dir,
            )
            result["skills"][sname] = {
                "sha_short": hasher.hexdigest()[:10],
                "commit_at": commit_at or None,
            }

    # Authoritative global rules hash & commit date from origin/main:rules/AGENTS.global.md
    proc_r = subprocess.run(
        ["git", "show", f"{ref}:rules/AGENTS.global.md"],
        cwd=str(repo_dir),
        capture_output=True,
        timeout=5.0,
    )
    if proc_r.returncode == 0 and proc_r.stdout:
        _, rules_at, _ = run_cmd(
            ["git", "log", "-1", "--format=%cI", ref, "--", "rules/AGENTS.global.md"],
            cwd=repo_dir,
        )
        rules_norm = proc_r.stdout.decode("utf-8", errors="replace").strip().encode("utf-8")
        result["rules"] = {
            "sha_short": hashlib.sha256(rules_norm).hexdigest()[:12],
            "commit_at": rules_at or None,
        }
    return result


def _iso_key(iso_str: str | None) -> str:
    if not iso_str:
        return ""
    try:
        return datetime.fromisoformat(str(iso_str).replace("Z", "+00:00")).astimezone().isoformat()
    except ValueError:
        return str(iso_str)


def compute_cross_device_diff(
    devices: list[dict[str, Any]],
    origin_baselines: dict[str, Any] | None = None,
) -> dict[str, Any]:
    origin_skills = (origin_baselines or {}).get("skills") or {}
    origin_rules = (origin_baselines or {}).get("rules") or None

    # Determine authoritative global rules baseline: prefer origin/main unless a device has a strictly newer unpushed edit
    rules_versions = [
        {
            "device_id": d["device"]["id"],
            "device_name": d["device"]["display_name"],
            "sha_short": d["rules"]["canonical_source"].get("sha256_short"),
            "mtime": d["rules"]["canonical_source"].get("mtime"),
            "in_git_repo": bool(d["rules"]["canonical_source"].get("in_git_repo", False)),
        }
        for d in devices
    ]
    if origin_rules and origin_rules.get("sha_short"):
        r_sha = origin_rules["sha_short"]
        r_at = origin_rules.get("commit_at")
        r_src = "origin/main"
        for rv in rules_versions:
            if (
                rv.get("sha_short")
                and rv["sha_short"] != r_sha
                and not rv.get("in_git_repo")
                and _iso_key(rv.get("mtime")) > _iso_key(r_at)
            ):
                r_sha = rv["sha_short"]
                r_at = rv.get("mtime")
                r_src = "device_ahead"
    else:
        latest_rv = max(rules_versions, key=lambda x: _iso_key(x.get("mtime")), default={})
        r_sha = latest_rv.get("sha_short")
        r_at = latest_rv.get("mtime")
        r_src = "latest_device"

    rules_baseline = {
        "canonical_sha_short": r_sha,
        "canonical_at": r_at,
        "canonical_source": r_src,
        "origin_sha_short": origin_rules.get("sha_short") if origin_rules else None,
        "origin_at": origin_rules.get("commit_at") if origin_rules else None,
        "in_origin_main": bool(origin_rules and origin_rules.get("sha_short")),
    }

    # Build unified Skills list across ALL devices + origin/main
    skills_union_map: dict[str, dict[str, Any]] = {}
    for idx, dev in enumerate(devices):
        did = dev["device"]["id"]
        for s in dev.get("skills", []):
            sname = s.get("name")
            if not sname:
                continue
            sdesc = s.get("description") or "共享技能"
            cat_id, cat_label = (
                (s["category"], s["category_label"])
                if s.get("category") and s.get("category_label")
                else classify_skill_category(sname, sdesc)
            )
            scope = s.get("scope") or ("work_only" if (cat_id == "ant_work" or cat_label == "蚂蚁专属") else "shared")
            item = skills_union_map.setdefault(
                sname,
                {
                    "name": sname,
                    "description": sdesc,
                    "category": cat_id,
                    "category_label": cat_label,
                    "scope": scope,
                    "github_synced": bool(s.get("github_synced", False)),
                    "github_at": s.get("github_at"),
                    "local": None,
                    "by_device": {},
                },
            )
            if scope == "work_only" or cat_id == "ant_work" or cat_label == "蚂蚁专属":
                item["scope"] = "work_only"
                item["category"] = "ant_work"
                item["category_label"] = "蚂蚁专属"
            if not item["description"] or item["description"] == "共享技能":
                if s.get("description"):
                    item["description"] = s["description"]
            if s.get("github_synced"):
                item["github_synced"] = True
                if _iso_key(s.get("github_at")) > _iso_key(item.get("github_at")):
                    item["github_at"] = s.get("github_at")
            if idx == 0:
                item["local"] = s
            item["by_device"][did] = {
                "installed": s.get("installed", True),
                "content_sha_short": s.get("content_sha_short"),
                "mtime": s.get("mtime"),
                "github_synced": bool(s.get("github_synced", False)),
                "mounts": s.get("mounts", {}),
            }

    # Apply authoritative origin/main (or latest commit/mtime) baseline to every unified skill
    unified_skills: list[dict[str, Any]] = []
    for sname, item in skills_union_map.items():
        orig = origin_skills.get(sname)
        if orig and orig.get("sha_short"):
            c_sha = orig["sha_short"]
            c_at = orig.get("commit_at") or item.get("github_at")
            c_src = "origin/main"
            gh_synced = True
            for d_info in item["by_device"].values():
                d_sha = d_info.get("content_sha_short")
                d_mt = d_info.get("mtime")
                if d_sha and d_sha != c_sha and not d_info.get("github_synced") and _iso_key(d_mt) > _iso_key(c_at):
                    c_sha = d_sha
                    c_at = d_mt
                    c_src = "device_ahead"
                    gh_synced = False
            item["github_synced"] = gh_synced
            item["github_at"] = orig.get("commit_at") or item.get("github_at")
            item["origin_sha_short"] = orig["sha_short"]
            item["origin_at"] = orig.get("commit_at")
            item["canonical_sha_short"] = c_sha
            item["canonical_at"] = c_at
            item["canonical_source"] = c_src
        else:
            dev_entries = list(item["by_device"].values())
            latest_dev = max(dev_entries, key=lambda x: _iso_key(x.get("mtime")), default={})
            item["origin_sha_short"] = None
            item["origin_at"] = None
            item["canonical_sha_short"] = latest_dev.get("content_sha_short")
            item["canonical_at"] = latest_dev.get("mtime")
            item["canonical_source"] = "latest_device"
        unified_skills.append(item)

    if len(devices) < 2:
        return {
            "compared_count": len(devices),
            "rules_consistent": True,
            "rules_baseline": rules_baseline,
            "rules_versions": rules_versions,
            "automation_diffs": [],
            "unified_skills": unified_skills,
        }

    base = devices[0]
    rule_shas = {d["rules"]["canonical_source"].get("sha256_short") for d in devices}
    rules_consistent = len(rule_shas) <= 1 and (
        not rules_baseline["canonical_sha_short"] or rule_shas == {rules_baseline["canonical_sha_short"]}
    )

    # Compare sync/maintenance + active automations across devices by (id or normalized name)
    by_key: dict[str, dict[str, Any]] = {}
    for dev in devices:
        did = dev["device"]["id"]
        dname = dev["device"]["display_name"]
        for auto in dev.get("automations", []):
            # Prioritize ACTIVE or sync/maintenance tasks in cross-device diff so paused legacy noise stays clean
            if auto["status"] != "ACTIVE" and auto["category"] not in ("sync", "maintenance"):
                continue
            key = auto["id"]
            entry = by_key.setdefault(
                key,
                {
                    "id": auto["id"],
                    "agent": auto.get("agent", "codex"),
                    "agent_label": auto.get("agent_label", "Codex"),
                    "name": auto["name"],
                    "short_name": auto.get("short_name") or auto["name"],
                    "short_desc": auto.get("short_desc") or auto["category_label"],
                    "schedule_human": auto["schedule_human"],
                    "category": auto["category"],
                    "category_label": auto["category_label"],
                    "presence": {},
                },
            )
            entry["presence"][did] = {
                "device_name": dname,
                "status": auto["status"],
                "schedule_human": auto["schedule_human"],
                "syncs_github": auto["syncs_github"],
                "repos": auto.get("repos", []),
                "last_run_at": auto.get("last_run_at"),
            }

    all_dids = [d["device"]["id"] for d in devices]
    auto_diffs: list[dict[str, Any]] = []
    for key, entry in by_key.items():
        present_ids = set(entry["presence"].keys())
        if len(present_ids) == len(all_dids):
            statuses = {v["status"] for v in entry["presence"].values()}
            schedules = {v["schedule_human"] for v in entry["presence"].values()}
            if len(statuses) > 1 or len(schedules) > 1:
                diff_kind = "config_mismatch"
                diff_label = "双机均有 · 状态/周期不一致"
            else:
                diff_kind = "aligned"
                diff_label = "双机一致"
        elif base["device"]["id"] in present_ids:
            diff_kind = "local_only"
            diff_label = f"仅 {base['device']['display_name']} 配置"
        else:
            other_names = [v["device_name"] for v in entry["presence"].values()]
            diff_kind = "remote_only"
            diff_label = f"仅 {'、'.join(other_names)} 配置"
        entry["diff_kind"] = diff_kind
        entry["diff_label"] = diff_label
        auto_diffs.append(entry)

    order = {"remote_only": 0, "config_mismatch": 1, "local_only": 2, "aligned": 3}
    auto_diffs.sort(key=lambda x: (order.get(x["diff_kind"], 9), 0 if x["category"] == "sync" else 1, x["name"]))

    return {
        "compared_count": len(devices),
        "rules_consistent": rules_consistent,
        "rules_baseline": rules_baseline,
        "rules_versions": rules_versions,
        "automation_diffs": auto_diffs,
        "unified_skills": unified_skills,
    }


def build_pending_rollout_plan(local_snap: dict[str, Any]) -> list[dict[str, Any]]:
    """Explicit read-only change plan awaiting user confirmation (never executed automatically)."""
    repo = local_snap["repo"]
    untracked_names = [u["path"] for u in repo.get("untracked_files", [])]
    return [
        {
            "step": "01",
            "title": "把全局规则和同步脚本放进 GitHub 私有库",
            "scope": f"{repo['name']}（main 分支）",
            "status": "awaiting_confirmation",
            "changes": [
                f"提交还没入库的脚本：{', '.join(untracked_names) or '（无）'}",
                "在仓库里新增 rules/AGENTS.global.md，保存你最新的全局协作规则",
                "给 sync_global_rules.py 加上三版本比对（上次基准、本机、远端），两边都改过时自动停下，避免互相覆盖",
                "新增上报脚本 agent_sync_report.py，把脱敏后的本机状态写进独立分支",
            ],
            "risk": "低。推送前会先展示完整改动清单，且只推到你的私有库。",
        },
        {
            "step": "02",
            "title": "新建专用的多电脑状态分支 sync-ledger",
            "scope": f"{repo['name']}（sync-ledger 分支）",
            "status": "awaiting_confirmation",
            "changes": [
                "这个分支只存各台电脑的状态记录（devices/<电脑名>.json），不和技能、规则的提交记录混在一起",
                "家用 Mac 只写自己的文件，公司 Mac 只写公司那份，两边同时上报也不会起冲突",
                "上报走独立临时目录，就算你本机正在改技能还没提交，也不会被卡住",
            ],
            "risk": "极低。上报前经过白名单脱敏和隐私检查，不上传提示词正文、密钥或账号凭证。",
        },
        {
            "step": "03",
            "title": "升级每天 09:00 的定时任务 sync-agent-rules",
            "scope": "~/.codex/automations/sync-agent-rules/automation.toml",
            "status": "awaiting_confirmation",
            "changes": [
                "保留现在的本机无损对齐（不破坏 WorkBuddy 记忆和 Antigravity 原有规则）",
                "增加检查 GitHub 远端新版本；只有本机没改动时才自动更新，有冲突就停下来提醒",
                "每天同步完顺手把本机状态和定时任务清单更新到 sync-ledger",
            ],
            "risk": "低。会先列出修改前后的完整对照，经你同意再改。",
        },
        {
            "step": "04",
            "title": "在公司电脑跑一次接入，两台 Mac 同屏可见",
            "scope": "公司 Mac（在终端或 Codex 执行一次）",
            "status": "after_step_02",
            "changes": [
                "在 ~/.local/share/codex-workbuddy-skills 拉取最新代码",
                "运行一次 python3 agent_sync_report.py --publish，把公司电脑的状态写进专属文件",
                "刷新看板，就能看到公司 Mac 的软件对齐情况，以及两边定时同步任务差了什么",
            ],
            "risk": "极低。只读扫描公司电脑的任务名称、周期和目录，不上传任何工作内容或密钥。",
        },
    ]


def build_shareable_snapshot(local_snap: dict[str, Any], home: Path) -> dict[str, Any]:
    """Build the strictly sanitized JSON payload intended for sync-ledger:devices/<device-id>.json."""
    shareable = {
        "schema_version": local_snap["schema_version"],
        "device": {
            "id": local_snap["device"]["id"],
            "display_name": local_snap["device"]["display_name"],
            "platform": local_snap["device"]["platform"],
        },
        "timestamps": local_snap["timestamps"],
        "repo": {
            "name": local_snap["repo"]["name"],
            "branch": local_snap["repo"]["branch"],
            "head_sha": local_snap["repo"]["head_sha"],
            "head_committed_at": local_snap["repo"]["head_committed_at"],
            "remote_sha": local_snap["repo"]["remote_sha"],
            "ahead": local_snap["repo"]["ahead"],
            "behind": local_snap["repo"]["behind"],
            "untracked_count": len(local_snap["repo"]["untracked_files"]),
            "untracked_paths": [u["path"] for u in local_snap["repo"]["untracked_files"]],
            "modified_paths": [m["path"] for m in local_snap["repo"]["modified_files"]],
        },
        "rules": {
            "source_sha256_short": local_snap["rules"]["canonical_source"]["sha256_short"],
            "source_mtime": local_snap["rules"]["canonical_source"]["mtime"],
            "source_in_git_repo": local_snap["rules"]["canonical_source"]["in_git_repo"],
            "all_installed_targets_synced": local_snap["rules"]["all_installed_targets_synced"],
        },
        "clients": [
            {
                "id": c["id"],
                "name": c["name"],
                "installed": c["installed"],
                "rules_status": c["rules_status"],
                "rules_sha_short": c["rules_sha_short"],
                "skills_linked": c["skills_linked"],
                "skills_expected": c["skills_expected"],
                "skills_status": c["skills_status"],
            }
            for c in local_snap["clients"]
        ],
        "skills": [
            {
                "name": s["name"],
                "description": s.get("description", ""),
                "category": s.get("category", "workflow"),
                "category_label": s.get("category_label", "工作流与效率"),
                "content_sha_short": s["content_sha_short"],
                "mtime": s["mtime"],
                "github_synced": bool(s.get("github_synced", False)),
                "github_at": s.get("github_at"),
                "origin": s.get("origin", "shared"),
                "apps": [
                    app_id
                    for app_id, st in (s.get("mounts") or {}).items()
                    if st in ("symlink_ok", "config_dir_mount", "local_only_ok")
                ],
            }
            for s in local_snap["skills"]
        ],
        "automations": [
            {
                "id": a["id"],
                "agent": a.get("agent", "codex"),
                "agent_label": a.get("agent_label", "Codex"),
                "source": a["source"],
                "name": a["name"],
                "short_name": a.get("short_name", a["name"]),
                "short_desc": a.get("short_desc", ""),
                "status": a["status"],
                "one_time": bool(a.get("one_time", False)),
                "schedule_human": a["schedule_human"],
                "category": a["category"],
                "targets": a["targets"],
                "repos": a["repos"],
                "syncs_github": a["syncs_github"],
                "last_run_at": a["last_run_at"],
                "next_run_at": a["next_run_at"],
            }
            for a in local_snap["automations"]
        ],
    }
    findings = run_secret_guard(shareable, home)
    return {
        "snapshot": shareable,
        "secret_guard_passed": len(findings) == 0,
        "secret_guard_findings": findings,
    }


def collect_board_state(
    *,
    home: Path | None = None,
    repo_dir: Path | None = None,
    check_remote: bool = True,
    include_demo: bool = False,
) -> dict[str, Any]:
    home_path = (home or Path.home()).expanduser()
    skills_repo = (repo_dir or (home_path / ".local/share/codex-workbuddy-skills")).expanduser()
    codex_dir = Path(os.environ.get("CODEX_HOME", home_path / ".codex")).expanduser() if home is None else home_path / ".codex"
    gemini_dir = home_path / ".gemini"
    workbuddy_dir = Path(os.environ.get("WORKBUDDY_CONFIG_DIR", home_path / ".workbuddy")).expanduser() if home is None else home_path / ".workbuddy"
    claude_dir = home_path / ".claude"
    cursor_dir = home_path / ".cursor"

    device = get_device_identity()
    repo_info = scan_repo(skills_repo, home_path, check_remote=check_remote)
    rules_info = scan_rules(home_path, skills_repo, codex_dir, gemini_dir, workbuddy_dir, claude_dir, cursor_dir)
    automations = scan_automations(home_path, codex_dir)
    clients, skills_list, retired_present = scan_skills_and_clients(
        home_path, skills_repo, rules_info, automations, codex_dir, gemini_dir, workbuddy_dir, claude_dir, cursor_dir
    )

    remote_devices = read_remote_ledger_devices(
        skills_repo,
        device["id"],
        fetch_ledger=bool(check_remote and repo_info.get("ledger_branch_exists")),
    )
    drifts = build_drifts(repo_info, rules_info, clients, retired_present, automations, len(remote_devices))

    sync_auto = next((a for a in automations if a["id"] == "sync-agent-rules"), None)
    last_check_run_at = sync_auto.get("last_run_at") if sync_auto else None

    local_snap: dict[str, Any] = {
        "schema_version": "1.0",
        "device": device,
        "timestamps": {
            "scanned_at": now_local_iso(),
            "last_local_rules_align_at": rules_info["last_align_at"],
            "last_local_check_run_at": last_check_run_at,
            "last_rules_source_edit_at": rules_info["canonical_source"]["mtime"],
            "last_repo_commit_at": repo_info["head_committed_at"],
            "last_remote_sync_at": repo_info["head_committed_at"],
            "last_ledger_report_at": None,
        },
        "repo": repo_info,
        "rules": rules_info,
        "clients": clients,
        "skills": skills_list,
        "retired_skills_present": retired_present,
        "drifts": drifts,
        "automations": automations,
    }

    shareable_bundle = build_shareable_snapshot(local_snap, home_path)
    local_snap["privacy_audit"] = {
        "sanitizer_mode": "allowlist_only",
        "redacted_fields_excluded": [
            "prompt（提示词全文）",
            "target_thread_id / account_id / user_id",
            "auth.json / .env / API Token",
            "本地聊天记录与软件专属记忆正文",
        ],
        "username_paths_masked": True,
        "secret_guard_passed": shareable_bundle["secret_guard_passed"],
        "secret_guard_findings": shareable_bundle["secret_guard_findings"],
    }

    all_devices = [local_snap] + remote_devices
    if include_demo and not remote_devices:
        all_devices.append(build_demo_company_device(local_snap))

    origin_baselines = read_origin_main_baselines(skills_repo)
    cross_diff = compute_cross_device_diff(all_devices, origin_baselines=origin_baselines)

    high_drifts = sum(1 for d in drifts if d["severity"] == "high")
    med_drifts = sum(1 for d in drifts if d["severity"] == "medium")
    installed_clients = [c for c in clients if c["installed"]]
    local_aligned = rules_info["all_installed_targets_synced"] and all(
        c["skills_status"] == "synced" for c in installed_clients
    )

    if high_drifts > 0:
        verdict_level = "action_needed"
        stale_days_num = repo_info.get("stale_days") or 0
        verdict_title = (
            f"本机 {len(installed_clients)} 款 AI 软件已对齐，但已经 {stale_days_num} 天没同步到其他电脑"
            if local_aligned
            else f"发现 {high_drifts} 处漏同步问题，需要先处理再同步到其他电脑"
        )
        summary_parts: list[str] = []
        untracked_paths = [u["path"] for u in repo_info.get("untracked_files", [])]
        changed_paths = sorted(
            {f["path"] for f in repo_info.get("modified_files", []) + repo_info.get("staged_files", [])}
        )
        if untracked_paths:
            names = "、".join(untracked_paths[:3]) + (f" 等 {len(untracked_paths)} 个文件" if len(untracked_paths) > 3 else "")
            summary_parts.append(f"{names} 还没提交进私有库")
        if changed_paths:
            names = "、".join(changed_paths[:3]) + (f" 等 {len(changed_paths)} 个文件" if len(changed_paths) > 3 else "")
            summary_parts.append(f"{names} 有本地修改未推送")
        if rules_info["canonical_source"]["exists"] and not rules_info["canonical_source"]["in_git_repo"]:
            summary_parts.append("全局规则 ~/.codex/AGENTS.md 不在仓库里")
        if not local_aligned:
            summary_parts.append("部分本机软件的规则或技能还未对齐")
        if isinstance(stale_days_num, int) and stale_days_num >= 14 and repo_info.get("head_committed_at"):
            summary_parts.append(f"远端仓库停在 {fmt_cn_dt(repo_info['head_committed_at'])[:10]}")
        verdict_summary = "，".join(summary_parts) + "。" if summary_parts else "存在未同步的本地改动。"
    elif med_drifts > 0:
        verdict_level = "warning"
        verdict_title = f"本机软件已对齐，有 {med_drifts} 项跨电脑同步提醒"
        verdict_summary = "；".join(d["title"] for d in drifts if d["severity"] == "medium") + "。"
    else:
        verdict_level = "healthy"
        verdict_title = f"本机 {len(installed_clients)} 款 AI 软件和 GitHub 仓库都已对齐"
        verdict_summary = "全局规则、共享技能和仓库工作区都没有遗漏。"

    repo_full_name = repo_info.get("name") or "lukecao7/codex-workbuddy-skills"
    onboard_prompt = "\n".join(
        [
            f"请把这台电脑接入我的 Agent Sync 跨电脑同步看板（私有库 {repo_full_name}），直接一步完成：",
            "",
            f"1. 同步私有库：若本机没有 ~/.local/share/codex-workbuddy-skills 则用 gh repo clone {repo_full_name} ~/.local/share/codex-workbuddy-skills；已有则拉取最新 main（保留本机未提交改动，不强行覆盖）。无需克隆看板网页源码。",
            "2. 安装独立轻量本机同步助手并首次上报：运行 `python3 ~/.local/share/codex-workbuddy-skills/helper/install_helper.py`。",
            "   - 会安装开机自启的本地回环同步服务（仅监听 127.0.0.1:4392，严格校验来源域名与隐私脱敏，不上传提示词正文、密钥、Token 或原始用户名）；",
            "   - 首次安装会自动扫描本机 Skills、全局规则与定时任务，经脱敏校验后仅写入 `sync-ledger` 分支的 `devices/<本机slug>.json`（不改动 main 工作区或其他电脑文件）；",
            "   - 以后每次打开或刷新云端 Agent Sync 网页，仅自动上报本机状态并识别当前电脑高亮整列（不静默覆盖本机文件）；有差异时点击本机红叉即可手动拉取，点击未上传红叉即可推送至 GitHub。",
            "3. 如需同时对齐共享 Skills、全局规则和每日定时同步任务，再依次执行：",
            "   - `python3 ~/.local/share/codex-workbuddy-skills/install.py`（软链共享 Skills，不覆盖未确认差异）",
            "   - `python3 ~/.local/share/codex-workbuddy-skills/sync_global_rules.py`（对齐已安装 AI 软件全局规则）",
            "   - 将 `automations/sync-agent-rules.toml` 与 `automations/weekly-mac-cleanup.toml` 展开本机路径后安装为 Codex 定时任务。",
            "4. 完成后简短告诉我：同步助手健康检查结果、本机上报了哪些独有 Skills / 规则 / 定时任务，以及 `sync-ledger` 提交号。",
        ]
    )

    return {
        "generated_at": now_local_iso(),
        "runtime_mode": "local",
        "read_only": True,
        "demo_mode": bool(include_demo and not remote_devices),
        "verdict": {
            "level": verdict_level,
            "title": verdict_title,
            "summary": verdict_summary,
            "local_aligned": local_aligned,
            "installed_clients_count": len(installed_clients),
            "registered_remote_devices_count": len(remote_devices),
            "high_drift_count": high_drifts,
            "medium_drift_count": med_drifts,
            "total_drift_count": len(drifts),
        },
        "local_device": local_snap,
        "devices": all_devices,
        "cross_device_diff": cross_diff,
        "shareable_snapshot": shareable_bundle,
        "pending_rollout_plan": build_pending_rollout_plan(local_snap),
        "onboard_prompt": onboard_prompt,
    }


def get_item_detail(
    kind: str,
    item_id: str,
    *,
    home: Path | None = None,
    repo_dir: Path | None = None,
) -> dict[str, Any] | None:
    """Read-only detail loader for clicking a Skill, Global Rule, or Scheduled Task."""
    if not item_id or "/" in item_id or "\\" in item_id or ".." in item_id:
        return None
    home_path = (home or Path.home()).expanduser()
    skills_repo = (repo_dir or (home_path / ".local/share/codex-workbuddy-skills")).expanduser()
    codex_dir = Path(os.environ.get("CODEX_HOME", home_path / ".codex")).expanduser() if home is None else home_path / ".codex"

    if kind == "skill":
        candidates = [
            skills_repo / "skills" / item_id,
            codex_dir / "skills" / item_id,
            home_path / ".workbuddy/skills" / item_id,
            home_path / ".gemini/antigravity/skills" / item_id,
        ]
        sdir = next((p for p in candidates if p.is_dir() and (p / "SKILL.md").is_file()), None)
        if not sdir:
            # Fallback to remote device ledger (e.g. Work Mac exclusive ant_work skills)
            for rdev in read_remote_ledger_devices(skills_repo, "", fetch_ledger=False):
                rs = next((s for s in rdev.get("skills", []) if s.get("name") == item_id), None)
                if rs:
                    dev_name = rdev.get("device", {}).get("display_name") or "远端电脑"
                    is_work_only = (
                        rs.get("scope") == "work_only"
                        or rs.get("category") == "ant_work"
                        or rs.get("category_label") == "蚂蚁专属"
                    )
                    apps_mounted = [k for k, v in (rs.get("mounts") or {}).items() if v == "symlink_ok"]
                    note = (
                        f"公司内部专用技能，仅保留在 {dev_name}，不同步至 Home Mac 与共享私有库。"
                        if is_work_only
                        else f"目前记录于 {dev_name}，本机尚未安装。"
                    )
                    return {
                        "kind": "skill",
                        "id": item_id,
                        "title": item_id,
                        "subtitle": f"{rs.get('category_label') or '终端专属'} · {rs.get('description') or ''}",
                        "updated_at": rs.get("mtime"),
                        "github_synced": bool(rs.get("github_synced", False)),
                        "file_count": 0,
                        "files": [],
                        "markdown": (
                            f"### 技能说明\n\n{rs.get('description') or '暂无说明'}\n\n"
                            f"- **所在终端**：{dev_name}\n"
                            f"- **已接入软件**：{', '.join(apps_mounted) if apps_mounted else '—'}\n"
                            f"- **说明**：{note}"
                        ),
                    }
            return None
        skill_md = (sdir / "SKILL.md").read_text(encoding="utf-8", errors="replace")
        # Strip YAML frontmatter for clean reading while keeping full body
        body = skill_md
        if body.startswith("---"):
            parts = body.split("---", 2)
            if len(parts) == 3:
                body = parts[2].strip()
        subfiles: list[str] = []
        for p in sorted(sdir.rglob("*")):
            rel = p.relative_to(sdir)
            if any(part in LOCAL_ONLY_DIRS for part in rel.parts) or not p.is_file():
                continue
            subfiles.append(str(rel))
        desc = read_skill_description(sdir)
        _, cat_label = classify_skill_category(item_id, desc)
        git_state = inspect_skill_git_state(skills_repo, item_id) if str(sdir.resolve()).startswith(str(skills_repo.resolve())) else {"synced_to_github": False, "last_commit_at": None}
        _, fcount, mtime = compute_skill_hash(sdir)
        return {
            "kind": "skill",
            "id": item_id,
            "title": item_id,
            "subtitle": f"{cat_label} · {desc}",
            "updated_at": git_state["last_commit_at"] if git_state["synced_to_github"] and git_state["last_commit_at"] else mtime,
            "github_synced": git_state["synced_to_github"],
            "file_count": fcount,
            "files": subfiles[:40],
            "markdown": body,
        }

    if kind == "rule":
        if item_id == "global-rules":
            src = codex_dir / "AGENTS.md"
            if not src.is_file():
                return None
            text = src.read_text(encoding="utf-8", errors="replace")
            return {
                "kind": "rule",
                "id": item_id,
                "title": "全局协作规则",
                "subtitle": "跨软件通用汇报、交付与指令约定（含 /ship、/park 等）",
                "updated_at": ts_to_iso(src.stat().st_mtime),
                "github_synced": False,
                "markdown": text,
            }
        if item_id == "sync-helper":
            helper = skills_repo / "sync_global_rules.py"
            if not helper.is_file():
                return None
            return {
                "kind": "rule",
                "id": item_id,
                "title": "规则同步程序",
                "subtitle": "将全局协作规则无损写入 Antigravity 与 WorkBuddy，保留原有记忆并留存备份",
                "updated_at": ts_to_iso(helper.stat().st_mtime),
                "github_synced": False,
                "markdown": (
                    "### 同步机制\n\n"
                    "- **Antigravity**：只更新顶部协作偏好，完整保留下方 `# 说人话` 正文。\n"
                    "- **WorkBuddy**：只替换 `SYNCED:GLOBAL_COLLAB_RULES` 标记区块，保留文件里原有的长期记忆与个人空间设置。\n"
                    "- **安全回退**：每次写入前自动备份旧文件，采用原子替换防止半写入损坏。\n"
                ),
            }
        return None

    if kind == "task":
        autos = scan_automations(home_path, codex_dir)
        match = next((a for a in autos if a["id"] == item_id), None)
        source_dev_name = None
        if not match:
            for rdev in read_remote_ledger_devices(skills_repo, "", fetch_ledger=False):
                rm = next((a for a in rdev.get("automations", []) if a.get("id") == item_id), None)
                if rm:
                    match = rm
                    source_dev_name = rdev.get("device", {}).get("display_name") or "远端电脑"
                    break
        if not match:
            return None
        lines = []
        if source_dev_name:
            lines.append(f"- **所在终端**：{source_dev_name}")
        lines.extend(
            [
                f"- **所属软件**：{match.get('agent_label') or match.get('source_label') or 'Codex'}",
                f"- **执行周期**：{match['schedule_human']}",
                f"- **当前状态**：{'运行中' if match['status'] == 'ACTIVE' else '已暂停'}",
                f"- **同步至 GitHub**：{'是' if match['syncs_github'] else '否（仅本机）'}",
                f"- **上次运行**：{fmt_cn_dt(match.get('last_run_at')) if match.get('last_run_at') else '暂无记录'}",
                f"- **下次运行**：{fmt_cn_dt(match.get('next_run_at')) if match.get('next_run_at') else '—'}",
            ]
        )
        if match.get("repos"):
            lines.append(f"- **关联仓库**：{', '.join(match['repos'])}")
        if match.get("targets"):
            lines.append(f"- **作用目录（已脱敏）**：{', '.join(match['targets'])}")
        return {
            "kind": "task",
            "id": item_id,
            "title": match.get("short_name") or match["name"],
            "subtitle": match.get("short_desc") or match["category_label"],
            "updated_at": match.get("last_run_at"),
            "github_synced": match["syncs_github"],
            "markdown": "\n".join(lines),
        }

    return None


def preview_sync_action(
    kind: str,
    item_id: str,
    *,
    home: Path | None = None,
    repo_dir: Path | None = None,
) -> dict[str, Any] | None:
    """Build a read-only preview of the exact files and commands for an explicit user-confirmed upload."""
    if not item_id or "/" in item_id or "\\" in item_id or ".." in item_id:
        return None
    home_path = (home or Path.home()).expanduser()
    skills_repo = (repo_dir or (home_path / ".local/share/codex-workbuddy-skills")).expanduser()
    codex_dir = Path(os.environ.get("CODEX_HOME", home_path / ".codex")).expanduser() if home is None else home_path / ".codex"

    if kind == "bundle" and item_id == "all-local":
        files: list[str] = []
        steps: list[str] = []
        skills_root = skills_repo / "skills"
        if skills_root.is_dir():
            for sdir in sorted(p for p in skills_root.iterdir() if p.is_dir() and (p / "SKILL.md").is_file()):
                gs = inspect_skill_git_state(skills_repo, sdir.name)
                if not gs["synced_to_github"]:
                    files.append(f"skills/{sdir.name}/")
                    steps.append(f"纳入未上传或有改动的 Skill：{sdir.name}")
        src = codex_dir / "AGENTS.md"
        dst = skills_repo / "rules/AGENTS.global.md"
        if src.is_file():
            src_sha = sha256_text(src.read_text(encoding="utf-8").strip())
            dst_sha = sha256_text(dst.read_text(encoding="utf-8").strip()) if dst.is_file() else None
            if src_sha != dst_sha:
                files.append("rules/AGENTS.global.md")
                steps.append("同步最新全局协作规则到仓库 rules/AGENTS.global.md")
        helper = skills_repo / "sync_global_rules.py"
        if helper.is_file():
            rc_ls, ls_out, _ = run_cmd(["git", "ls-files", "--error-unmatch", "sync_global_rules.py"], cwd=skills_repo)
            rc_st, st_out, _ = run_cmd(["git", "status", "--porcelain=v1", "--", "sync_global_rules.py"], cwd=skills_repo, strip_output=False)
            if rc_ls != 0 or not ls_out or st_out.strip():
                files.append("sync_global_rules.py")
                steps.append("提交规则同步程序 sync_global_rules.py")
        if not files:
            return None
        steps.append("先核对远端 origin/main 无分叉，再一次性提交并推送（不混入其他未提交文件）")
        return {
            "kind": "bundle",
            "id": "all-local",
            "title": "把本机最新更新全部上传到 GitHub",
            "target": "lukecao7/codex-workbuddy-skills（main 分支）",
            "action_label": "确认全部提交并推送",
            "summary": f"将本机尚未同步到 GitHub 的 {len(files)} 项更新保存为最新版本，供其他电脑直接拉取对齐。",
            "files": files,
            "steps": steps,
        }

    if kind == "skill":
        sdir = skills_repo / "skills" / item_id
        if not (sdir.is_dir() and (sdir / "SKILL.md").is_file()):
            return None
        files = []
        total_bytes = 0
        for p in sorted(sdir.rglob("*")):
            rel = p.relative_to(skills_repo)
            if any(part in LOCAL_ONLY_DIRS for part in rel.parts) or not p.is_file():
                continue
            files.append(str(rel))
            total_bytes += p.stat().st_size
        return {
            "kind": "skill",
            "id": item_id,
            "title": f"上传 Skill「{item_id}」到 GitHub",
            "target": "lukecao7/codex-workbuddy-skills（main 分支）",
            "action_label": "确认提交并推送",
            "summary": f"只提交该技能目录内的 {len(files)} 个文件（共 {total_bytes:,} 字节），不改动仓库里其他未提交文件。",
            "files": files[:30],
            "steps": [
                f"只暂存 skills/{item_id}/",
                f"创建提交：Add/update skill {item_id}",
                "先核对远端无分叉，再推送至 origin/main",
            ],
        }

    if kind == "rule" and item_id == "global-rules":
        src = codex_dir / "AGENTS.md"
        if not src.is_file():
            return None
        content = src.read_text(encoding="utf-8", errors="replace")
        dst = skills_repo / "rules/AGENTS.global.md"
        existing = dst.read_text(encoding="utf-8", errors="replace") if dst.is_file() else ""
        diff_lines = build_short_diff(existing, content, "rules/AGENTS.global.md", max_lines=40)
        return {
            "kind": "rule",
            "id": "global-rules",
            "title": "上传「全局协作规则」到 GitHub",
            "target": "lukecao7/codex-workbuddy-skills（main 分支）",
            "action_label": "确认提交并推送",
            "summary": f"将本机全局规则写入仓库 rules/AGENTS.global.md（{len(content.splitlines())} 行），只提交该文件，便于其他电脑同步。",
            "files": ["rules/AGENTS.global.md"],
            "diff_preview": diff_lines,
            "steps": [
                "将 ~/.codex/AGENTS.md 复制为仓库内 rules/AGENTS.global.md",
                "只暂存 rules/AGENTS.global.md 并创建提交",
                "先核对远端无分叉，再推送至 origin/main",
            ],
        }

    if kind == "rule" and item_id == "sync-helper":
        helper = skills_repo / "sync_global_rules.py"
        if not helper.is_file():
            return None
        return {
            "kind": "rule",
            "id": "sync-helper",
            "title": "上传「规则同步程序」到 GitHub",
            "target": "lukecao7/codex-workbuddy-skills（main 分支）",
            "action_label": "确认提交并推送",
            "summary": f"提交本机已写好的规则同步程序（{helper.stat().st_size:,} 字节），让其他电脑拉取仓库后也能无损同步全局规则。",
            "files": ["sync_global_rules.py"],
            "steps": [
                "只暂存 sync_global_rules.py",
                "创建提交：Add sync_global_rules.py",
                "先核对远端无分叉，再推送至 origin/main",
            ],
        }

    if kind == "task" and item_id == "sync-agent-rules":
        toml_path = codex_dir / "automations/sync-agent-rules/automation.toml"
        if not toml_path.is_file():
            return None
        return {
            "kind": "task",
            "id": "sync-agent-rules",
            "title": "为「同步全局规则」定时任务开启 GitHub 同步",
            "target": "本机定时任务 sync-agent-rules（每天 9:00）",
            "action_label": "暂需在对话中确认具体改法",
            "read_only_plan": True,
            "summary": "开启前需先完成全局规则入库和跨电脑状态分支（sync-ledger）初始化，随后在每日 9:00 任务里补上远端检查与脱敏上报步骤。",
            "files": ["~/.codex/automations/sync-agent-rules/automation.toml"],
            "steps": [
                "保留现有本机无损对齐（sync_global_rules.py 与 install.py --check）",
                "增加只读检查远端新版本，本机无未提交改动时安全快进更新",
                "将本机脱敏状态上报至独立 sync-ledger 分支，有冲突时只提醒不覆盖",
            ],
        }

    return None


def execute_sync_action(
    kind: str,
    item_id: str,
    *,
    home: Path | None = None,
    repo_dir: Path | None = None,
) -> dict[str, Any]:
    """Execute a strictly scoped, user-confirmed commit + push to origin/main (never force-pushes)."""
    plan = preview_sync_action(kind, item_id, home=home, repo_dir=repo_dir)
    if not plan:
        return {"ok": False, "error": "找不到对应的待同步项目"}
    if plan.get("read_only_plan"):
        return {"ok": False, "error": "该定时任务需先完成仓库初始化后在对话中确认具体改动"}

    home_path = (home or Path.home()).expanduser()
    skills_repo = (repo_dir or (home_path / ".local/share/codex-workbuddy-skills")).expanduser()
    codex_dir = Path(os.environ.get("CODEX_HOME", home_path / ".codex")).expanduser() if home is None else home_path / ".codex"

    if not (skills_repo / ".git").exists():
        return {"ok": False, "error": "本地同步仓库未初始化"}

    # 1. Fetch origin/main first and refuse if remote diverged (never force push)
    rc_f, _, err_f = run_cmd(["git", "fetch", "--no-tags", "origin", "main"], cwd=skills_repo, timeout=10.0)
    if rc_f != 0:
        return {"ok": False, "error": f"拉取远端状态失败：{err_f or '请检查网络或 GitHub 登录状态'}"}

    rc_ab, ab_out, _ = run_cmd(["git", "rev-list", "--left-right", "--count", "HEAD...origin/main"], cwd=skills_repo)
    if rc_ab == 0 and ab_out:
        cols = ab_out.split()
        if len(cols) == 2 and int(cols[1]) > 0:
            return {"ok": False, "error": f"远端 origin/main 领先本机 {cols[1]} 个提交，为避免覆盖已中止，请先在终端合并后再推送。"}

    # Refuse if unrelated files are already staged in index so we never leak unrelated edits
    _, staged_out, _ = run_cmd(["git", "diff", "--cached", "--name-only"], cwd=skills_repo)
    if staged_out.strip():
        return {"ok": False, "error": f"仓库暂存区已有其他未提交改动（{staged_out.splitlines()[0]}），已中止以避免误提交。"}

    # 2. Apply strictly scoped path & commit message
    scoped_paths: list[str] = []
    if kind == "bundle" and item_id == "all-local":
        for rel in plan["files"]:
            clean_rel = rel.rstrip("/")
            if clean_rel == "rules/AGENTS.global.md":
                src = codex_dir / "AGENTS.md"
                dst = skills_repo / "rules/AGENTS.global.md"
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_text(src.read_text(encoding="utf-8"), encoding="utf-8")
            scoped_paths.append(clean_rel)
        commit_msg = "Sync local skills and global rules"
    elif kind == "skill":
        scoped_paths = [f"skills/{item_id}"]
        commit_msg = f"Sync skill: {item_id}"
    elif kind == "rule" and item_id == "global-rules":
        src = codex_dir / "AGENTS.md"
        dst = skills_repo / "rules/AGENTS.global.md"
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(src.read_text(encoding="utf-8"), encoding="utf-8")
        scoped_paths = ["rules/AGENTS.global.md"]
        commit_msg = "Sync global collaboration rules"
    elif kind == "rule" and item_id == "sync-helper":
        scoped_paths = ["sync_global_rules.py"]
        commit_msg = "Add sync_global_rules.py"
    else:
        return {"ok": False, "error": "不支持的同步操作类型"}

    rc_add, _, err_add = run_cmd(["git", "add", "--", *scoped_paths], cwd=skills_repo)
    if rc_add != 0:
        return {"ok": False, "error": f"暂存文件失败：{err_add}"}

    rc_diff, _, _ = run_cmd(["git", "diff", "--cached", "--quiet"], cwd=skills_repo)
    if rc_diff != 0:
        rc_cm, _, err_cm = run_cmd(["git", "commit", "-m", commit_msg, "--", *scoped_paths], cwd=skills_repo)
        if rc_cm != 0:
            return {"ok": False, "error": f"创建提交失败：{err_cm}"}

    rc_push, _, err_push = run_cmd(["git", "push", "origin", "HEAD:main"], cwd=skills_repo, timeout=15.0)
    if rc_push != 0:
        return {"ok": False, "error": f"推送到 GitHub 失败：{err_push}"}

    _, head_sha, _ = run_cmd(["git", "rev-parse", "--short", "HEAD"], cwd=skills_repo)
    return {
        "ok": True,
        "commit_sha": head_sha,
        "scoped_paths": scoped_paths,
        "message": f"已提交并推送到 GitHub（{head_sha}）",
    }


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Read-only scan for Agent Sync Board")
    parser.add_argument("--no-remote", action="store_true", help="Skip live git ls-remote check")
    parser.add_argument("--demo", action="store_true", help="Include labeled demo remote device")
    parser.add_argument("--snapshot-only", action="store_true", help="Print only sanitized shareable snapshot JSON")
    args = parser.parse_args()

    state = collect_board_state(check_remote=not args.no_remote, include_demo=args.demo)
    if args.snapshot_only:
        print(json.dumps(state["shareable_snapshot"], ensure_ascii=False, indent=2))
    else:
        print(json.dumps(state, ensure_ascii=False, indent=2))
