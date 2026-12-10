import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE_CANDIDATES = [
  path.resolve(__dirname, "../_data/bundle.json"),
  path.resolve(process.cwd(), "api/_data/bundle.json"),
];

const CACHE_TTL_MS = 15_000;
let liveCache = { ts: 0, state: null, details: null };

const CRON_DOW_NAMES = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
const CRON_DOW_CN = { 0: "周日", 1: "周一", 2: "周二", 3: "周三", 4: "周四", 5: "周五", 6: "周六" };

function expandCronDow(field) {
  if (field === "*" || field === "?") return [0, 1, 2, 3, 4, 5, 6];
  const days = [];
  for (const rawSeg of String(field).split(",")) {
    const seg = rawSeg.trim().toUpperCase();
    if (!seg || seg.includes("/")) return null;
    if (seg.includes("-")) {
      const [a, b] = seg.split("-", 2);
      const lo = Object.hasOwn(CRON_DOW_NAMES, a) ? CRON_DOW_NAMES[a] : /^\d+$/.test(a) ? Number(a) : -1;
      const hi = Object.hasOwn(CRON_DOW_NAMES, b) ? CRON_DOW_NAMES[b] : /^\d+$/.test(b) ? Number(b) : -1;
      if (lo < 0 || hi < 0 || lo > 7 || hi > 7) return null;
      let cur = lo === 7 ? 0 : lo;
      while (true) {
        const norm = cur === 7 ? 0 : cur;
        if (!days.includes(norm)) days.push(norm);
        if (cur === hi) break;
        cur = (cur + 1) % 8;
        if (days.length > 7) return null;
      }
    } else {
      const val = Object.hasOwn(CRON_DOW_NAMES, seg) ? CRON_DOW_NAMES[seg] : /^\d+$/.test(seg) ? Number(seg) : -1;
      if (val < 0 || val > 7) return null;
      const norm = val === 7 ? 0 : val;
      if (!days.includes(norm)) days.push(norm);
    }
  }
  return days.length ? days : null;
}

export function formatScheduleHuman(raw) {
  const txt = String(raw || "").trim();
  if (!txt) return "—";
  // Collapse redundant 7-day weekly listing from legacy ledgers
  const collapsed = txt.replace(/^每(?:周[日一二三四五六]、){6}周[日一二三四五六](?=\s|$)/, "每天");
  const cleaned = collapsed.replace(/^(?:CRON_TZ|TZ)=\S+\s+/, "").trim();
  const fields = cleaned.split(/\s+/);
  if (fields.length !== 5) return collapsed;
  const [minute, hour, dom, month, dow] = fields;
  const pad2 = (n) => String(Number(n)).padStart(2, "0");

  if (dom === "*" && month === "*" && dow === "*") {
    const mStep = minute.match(/^\*\/(\d+)$/);
    if (mStep && hour === "*") return `每 ${Number(mStep[1])} 分钟`;
    const hStep = hour.match(/^\*\/(\d+)$/);
    if (hStep && /^\d+$/.test(minute)) {
      const n = Number(hStep[1]);
      const mm = Number(minute);
      return mm === 0 ? `每 ${n} 小时` : `每 ${n} 小时（:${pad2(mm)}）`;
    }
  }

  let dayPrefix = "";
  if (dom === "*" && month === "*") {
    const dows = expandCronDow(dow);
    if (!dows) return cleaned;
    const dset = new Set(dows);
    if (dset.size === 7) dayPrefix = "每天";
    else if (dset.size === 5 && [1, 2, 3, 4, 5].every((d) => dset.has(d))) dayPrefix = "工作日";
    else if (dset.size === 2 && dset.has(0) && dset.has(6)) dayPrefix = "每周末";
    else if (dows.length === 1) dayPrefix = `每${CRON_DOW_CN[dows[0]]}`;
    else {
      const ordered = [...dset].sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b));
      dayPrefix = `每${ordered.map((d) => CRON_DOW_CN[d]).join("、")}`;
    }
  } else if (month === "*" && /^\d+$/.test(dom) && (dow === "*" || dow === "?")) {
    dayPrefix = `每月 ${Number(dom)} 日`;
  } else if (/^\d+$/.test(month) && /^\d+$/.test(dom) && (dow === "*" || dow === "?")) {
    dayPrefix = `每年 ${Number(month)} 月 ${Number(dom)} 日`;
  } else {
    return cleaned;
  }

  if (hour === "*" && /^\d+$/.test(minute)) {
    const mm = Number(minute);
    const tp = mm === 0 ? "每小时整点" : `每小时 :${pad2(mm)}`;
    return dayPrefix === "每天" ? tp : `${dayPrefix} ${tp}`;
  }

  const hrRange = hour.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
  if (hrRange && /^\d+$/.test(minute)) {
    const h1 = Number(hrRange[1]);
    const h2 = Number(hrRange[2]);
    const step = hrRange[3] ? Number(hrRange[3]) : 1;
    const mm = Number(minute);
    if (h1 <= 23 && h2 <= 23 && mm <= 59) {
      const stepTxt = step === 1 ? "每小时" : `每 ${step} 小时`;
      return `${dayPrefix} ${pad2(h1)}:${pad2(mm)}–${pad2(h2)}:${pad2(mm)} ${stepTxt}`;
    }
  }

  if (/^\d+$/.test(minute) && hour.split(",").every((h) => /^\d+$/.test(h))) {
    const mm = Number(minute);
    const hrs = hour.split(",").map(Number);
    if (mm <= 59 && hrs.every((h) => h <= 23)) {
      return `${dayPrefix} ${hrs.map((h) => `${pad2(h)}:${pad2(mm)}`).join(" / ")}`;
    }
  }

  if (/^\d+$/.test(hour) && minute.split(",").every((m) => /^\d+$/.test(m))) {
    const hh = Number(hour);
    const mins = minute.split(",").map(Number);
    if (hh <= 23 && mins.every((m) => m <= 59)) {
      return `${dayPrefix} ${mins.map((m) => `${pad2(hh)}:${pad2(m)}`).join(" / ")}`;
    }
  }

  return cleaned;
}

export function toShanghaiIso(input) {
  if (!input) return null;
  const dt = new Date(input);
  if (Number.isNaN(dt.getTime())) return String(input);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(dt);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hh = map.hour === "24" ? "00" : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hh}:${map.minute}:${map.second}+08:00`;
}

export function loadBundledData() {
  for (const candidate of BUNDLE_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return JSON.parse(fs.readFileSync(candidate, "utf8"));
    }
  }
  return null;
}

export function classifySkillCategory(name, desc = "") {
  const blob = `${name} ${desc}`.toLowerCase();
  if (/(design|mckinsey|chart|graph|visual|ui|视觉|图表|排版|网页)/.test(blob)) {
    return ["visual", "视觉与图表"];
  }
  if (/(plain-speak|speak|write|prd|topic|表达|说人话|写|改稿|翻译|产品)/.test(blob)) {
    return ["writing", "表达与产品"];
  }
  return ["workflow", "工作流与效率"];
}

export function extractFrontmatterDescription(md, fallback = "共享技能") {
  const text = String(md || "");
  const fm = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (fm) {
    const m = fm[1].match(/^description\s*:\s*(.+)$/m);
    if (m) {
      return m[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t && !t.startsWith("#") && !t.startsWith("---")) {
      return t.slice(0, 60);
    }
  }
  return fallback;
}

export function parseGlobalRuleDigest(md) {
  const bullets = [];
  for (const raw of String(md || "").split("\n")) {
    const m = raw.match(/^\s*-\s+(.+)$/);
    if (m) bullets.push(m[1].trim());
  }
  const groups = [
    { topic: "默认表达", items: [] },
    { topic: "执行与授权", items: [] },
    { topic: "开发与交付", items: [] },
    { topic: "其他规则", items: [] },
  ];
  for (const b of bullets) {
    if (/(简体中文|plain-speak|CEO|硬标准|表达)/.test(b)) {
      groups[0].items.push(b);
    } else if (/(执行请求|授权|可逆选择|Skill 和历史)/.test(b)) {
      groups[1].items.push(b);
    } else if (/(最简方案|\/ship|纠错|Prompt|交付与判断|可复核)/.test(b)) {
      groups[2].items.push(b);
    } else {
      groups[3].items.push(b);
    }
  }
  return groups.filter((g) => g.items.length > 0);
}

async function ghJson(url, token) {
  const res = await fetch(url, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-sync-board-cloud",
    },
  });
  if (!res.ok) {
    const err = new Error(`GitHub API ${res.status}: ${url}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function buildOnboardPrompt(repoName) {
  const repoFull = repoName || "lukecao7/codex-workbuddy-skills";
  return [
    `请把这台电脑接入我的 Agent Sync 跨电脑同步看板（私有库 ${repoFull}），直接一步完成：`,
    "",
    `1. 同步私有库：若本机没有 ~/.local/share/codex-workbuddy-skills 则用 gh repo clone ${repoFull} ~/.local/share/codex-workbuddy-skills；已有则拉取最新 main（保留本机未提交改动，不强行覆盖）。无需克隆看板网页源码。`,
    "2. 安装独立轻量本机同步助手并首次上报：运行 `python3 ~/.local/share/codex-workbuddy-skills/helper/install_helper.py`。",
    "   - 会安装开机自启的本地回环同步服务（仅监听 127.0.0.1:4392，严格校验来源域名与隐私脱敏，不上传提示词正文、密钥、Token 或原始用户名）；",
    "   - 首次安装会自动扫描本机 Skills、全局规则与定时任务，经脱敏校验后仅写入 `sync-ledger` 分支的 `devices/<本机slug>.json`（不改动 main 工作区或其他电脑文件）；",
    "   - 以后每次打开或刷新云端 Agent Sync 网页，仅自动上报本机状态并识别当前电脑高亮整列（不静默覆盖本机文件）；有差异时点击本机红叉即可手动拉取，点击未上传红叉即可推送至 GitHub。",
    "3. 如需同时对齐共享 Skills、全局规则和每日定时同步任务，再依次执行：",
    "   - `python3 ~/.local/share/codex-workbuddy-skills/install.py`（软链共享 Skills，不覆盖未确认差异）",
    "   - `python3 ~/.local/share/codex-workbuddy-skills/sync_global_rules.py`（对齐已安装 AI 软件全局规则）",
    "   - 将 `automations/sync-agent-rules.toml` 与 `automations/weekly-mac-cleanup.toml` 展开本机路径后安装为 Codex 定时任务。",
    "4. 完成后简短告诉我：同步助手健康检查结果、本机上报了哪些独有 Skills / 规则 / 定时任务，以及 `sync-ledger` 提交号。",
  ].join("\n");
}

function isWorkOnlySkill(s) {
  return (
    s?.scope === "work_only" ||
    s?.category === "ant_work" ||
    s?.category_label === "蚂蚁专属"
  );
}

function isoSortKey(iso) {
  if (!iso) return 0;
  const ms = Date.parse(String(iso));
  return Number.isNaN(ms) ? 0 : ms;
}

function decodeBase64Buffer(obj) {
  if (!obj || !obj.content) return Buffer.alloc(0);
  return Buffer.from(String(obj.content).replace(/\n/g, ""), "base64");
}

const LOCAL_ONLY_PARTS = new Set(["node_modules", "__pycache__", ".git", ".venv", "venv", ".DS_Store"]);

function isIgnoredSkillRel(relPath) {
  const parts = String(relPath || "").split("/");
  if (parts.some((p) => LOCAL_ONLY_PARTS.has(p))) return true;
  return /\.(pyc|pyo|bak)$/i.test(relPath);
}

function comparePathParts(a, b) {
  const pa = String(a).split("/");
  const pb = String(b).split("/");
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

export function computeSkillDirHash(fileBuffers) {
  const sorted = [...fileBuffers].sort((a, b) => comparePathParts(a.rel, b.rel));
  const hasher = crypto.createHash("sha256");
  for (const { rel, buf } of sorted) {
    hasher.update(Buffer.from(rel, "utf8"));
    hasher.update(Buffer.from([0]));
    hasher.update(buf);
    hasher.update(Buffer.from([0]));
  }
  return hasher.digest("hex").slice(0, 10);
}

function decodeBase64Content(obj) {
  if (!obj || !obj.content) return "";
  return decodeBase64Buffer(obj).toString("utf8");
}

function normalizeDeviceLabel(dev, isPrimary) {
  const raw = String(dev?.display_name || dev?.id || "");
  if (/work/i.test(raw) || /公司/.test(raw)) return "Work Mac";
  if (isPrimary) return "Home Mac";
  return raw || "Mac";
}

function toMountsMap(skill, clients) {
  const mounts = {};
  const installedIds = new Set((clients || []).filter((c) => c.installed).map((c) => c.id));
  const apps = Array.isArray(skill.apps) ? new Set(skill.apps) : null;
  for (const cid of ["codex", "antigravity", "workbuddy", "claude_code", "cursor"]) {
    if (!installedIds.has(cid)) {
      mounts[cid] = "not_installed";
    } else if (skill.mounts && skill.mounts[cid]) {
      mounts[cid] = skill.mounts[cid];
    } else if (apps) {
      mounts[cid] = apps.has(cid) ? "symlink_ok" : "missing";
    } else {
      mounts[cid] = skill.installed === false ? "missing" : "symlink_ok";
    }
  }
  return mounts;
}

export function buildMergedCloudState({
  repoName,
  mainCommit,
  mainSkills,
  mainRulesMd,
  mainRulesAt,
  ledgerDevices,
  fallbackBundle,
}) {
  const primaryHint = (process.env.PRIMARY_DEVICE_ID || "lukedemacbook-air").toLowerCase();
  const sortedDevices = [...ledgerDevices].sort((a, b) => {
    const aid = String(a?.device?.id || "").toLowerCase();
    const bid = String(b?.device?.id || "").toLowerCase();
    const aPri = aid === primaryHint || aid.includes("macbook") || aid.includes("home") ? 0 : 1;
    const bPri = bid === primaryHint || bid.includes("macbook") || bid.includes("home") ? 0 : 1;
    return aPri - bPri || aid.localeCompare(bid);
  });

  const fallbackLocal = fallbackBundle?.state?.local_device;
  const rawPrimary = sortedDevices[0] || null;
  const rawRemotes = sortedDevices.slice(1);

  const rulesSha = mainRulesMd
    ? crypto.createHash("sha256").update(mainRulesMd.trim(), "utf8").digest("hex").slice(0, 12)
    : rawPrimary?.rules?.source_sha256_short || "";

  function hydrateDevice(raw, isPrimary) {
    if (!raw && fallbackLocal) {
      return {
        ...fallbackLocal,
        device: {
          ...fallbackLocal.device,
          short_label: "Home Mac",
        },
      };
    }
    const clients = Array.isArray(raw.clients) && raw.clients.length
      ? raw.clients
      : Object.entries(raw.rules?.apps || { codex: true, antigravity: true }).map(([id, ok]) => ({
          id,
          name: id,
          installed: true,
          rules_status: ok ? "synced" : "drifted",
        }));

    const rawSkills = (raw.skills || []).map((s) => {
      const mainRef = mainSkills.get(s.name);
      const [cat, catLabel] = s.category && s.category_label
        ? [s.category, s.category_label]
        : classifySkillCategory(s.name, s.description || mainRef?.description || "");
      const scope = s.scope || (cat === "ant_work" || catLabel === "蚂蚁专属" ? "work_only" : "shared");
      return {
        name: s.name,
        description: s.description || mainRef?.description || "共享技能",
        category: cat,
        category_label: catLabel,
        scope,
        content_sha_short: s.content_sha_short || mainRef?.content_sha_short || "",
        mtime: toShanghaiIso(s.mtime) || mainRef?.github_at || null,
        github_synced: mainRef
          ? s.content_sha_short && s.content_sha_short === mainRef.content_sha_short
            ? true
            : Boolean(s.github_synced)
          : Boolean(s.github_synced),
        github_at: mainRef?.github_at || toShanghaiIso(s.github_at) || null,
        origin: s.origin || (mainRef ? "shared" : "device_local"),
        mounts: toMountsMap(s, clients),
      };
    });

    const autos = (raw.automations || []).map((a) => ({
      ...a,
      agent: a.agent || "codex",
      agent_label:
        a.agent_label ||
        { codex: "Codex", antigravity: "Antigravity", workbuddy: "WorkBuddy", macos: "macOS 后台" }[
          a.agent || "codex"
        ] ||
        "Codex",
      status: String(a.status || "ACTIVE").toUpperCase(),
      one_time: Boolean(a.one_time),
      schedule_human: formatScheduleHuman(a.schedule_human || a.schedule_raw || ""),
      last_run_at: toShanghaiIso(a.last_run_at),
    }));

    const rulesSynced = raw.rules?.all_installed_targets_synced !== false;
    const ruleTargets = clients
      .filter((c) => c.installed && c.id !== "codex")
      .map((c) => ({
        client_id: c.id,
        client_name: c.name || c.id,
        synced: c.rules_status !== "drifted" && rulesSynced,
        mtime: toShanghaiIso(raw.rules?.source_mtime) || mainRulesAt,
      }));

    return {
      schema_version: raw.schema_version || "1.0",
      device: {
        id: raw.device?.id || (isPrimary ? "home-mac" : "work-mac"),
        display_name: normalizeDeviceLabel(raw.device, isPrimary),
        short_label: normalizeDeviceLabel(raw.device, isPrimary),
        platform: raw.device?.platform || "macOS",
      },
      timestamps: {
        scanned_at: toShanghaiIso(raw.timestamps?.scanned_at),
        last_local_rules_align_at: toShanghaiIso(raw.timestamps?.last_local_rules_align_at),
        last_ledger_report_at: toShanghaiIso(raw.timestamps?.last_ledger_report_at),
      },
      repo: {
        name: repoName,
        branch: "main",
        head_sha: mainCommit?.sha || raw.repo?.head_sha || "",
        head_committed_at: mainCommit?.at || toShanghaiIso(raw.repo?.head_committed_at),
        remote_sha: mainCommit?.sha || raw.repo?.remote_sha || "",
        ahead: 0,
        behind: 0,
        untracked_files: [],
        modified_files: [],
      },
      rules: {
        canonical_source: {
          sha256_short: raw.rules?.source_sha256_short || rulesSha,
          mtime: toShanghaiIso(raw.rules?.source_mtime) || mainRulesAt,
          in_git_repo: rulesSha
            ? raw.rules?.source_sha256_short && raw.rules.source_sha256_short === rulesSha
              ? true
              : Boolean(raw.rules?.source_in_git_repo)
            : Boolean(raw.rules?.source_in_git_repo),
        },
        all_installed_targets_synced: rulesSynced,
        targets: ruleTargets,
        digest: mainRulesMd
          ? parseGlobalRuleDigest(mainRulesMd)
          : fallbackLocal?.rules?.digest || [],
        app_extras: fallbackLocal?.rules?.app_extras || [],
      },
      clients,
      skills: rawSkills,
      automations: autos,
    };
  }

  const localDevice = hydrateDevice(rawPrimary, true);
  const remoteDevices = rawRemotes.map((r) => hydrateDevice(r, false));
  const allDevices = [localDevice, ...remoteDevices];

  // Authoritative Global Rules baseline: prefer origin/main unless a device has a strictly newer unpushed edit
  const rulesVersions = allDevices.map((d) => ({
    device_id: d.device.id,
    device_name: d.device.display_name,
    sha_short: d.rules?.canonical_source?.sha256_short || null,
    mtime: d.rules?.canonical_source?.mtime || null,
    in_git_repo: Boolean(d.rules?.canonical_source?.in_git_repo),
  }));
  let rulesCanonSha = rulesSha || null;
  let rulesCanonAt = mainRulesAt || null;
  let rulesCanonSource = rulesSha ? "origin/main" : "latest_device";
  if (rulesCanonSha) {
    for (const rv of rulesVersions) {
      if (
        rv.sha_short &&
        rv.sha_short !== rulesCanonSha &&
        !rv.in_git_repo &&
        isoSortKey(rv.mtime) > isoSortKey(rulesCanonAt)
      ) {
        rulesCanonSha = rv.sha_short;
        rulesCanonAt = rv.mtime;
        rulesCanonSource = "device_ahead";
      }
    }
  } else {
    const latestRv = [...rulesVersions].sort((a, b) => isoSortKey(b.mtime) - isoSortKey(a.mtime))[0];
    rulesCanonSha = latestRv?.sha_short || null;
    rulesCanonAt = latestRv?.mtime || null;
  }
  const rulesBaseline = {
    canonical_sha_short: rulesCanonSha,
    canonical_at: rulesCanonAt,
    canonical_source: rulesCanonSource,
    origin_sha_short: rulesSha || null,
    origin_at: mainRulesAt || null,
    in_origin_main: Boolean(rulesSha),
  };

  // Unified skills across GitHub main + every connected device
  const skillNames = new Set();
  for (const name of mainSkills.keys()) skillNames.add(name);
  for (const dev of allDevices) {
    for (const s of dev.skills || []) skillNames.add(s.name);
  }

  const unifiedSkills = [...skillNames].sort().map((name) => {
    const mainRef = mainSkills.get(name) || null;
    const localSkill = (localDevice.skills || []).find((s) => s.name === name) || null;
    const byDevice = {};
    let desc = localSkill?.description || mainRef?.description || "";
    let cat = localSkill?.category || mainRef?.category;
    let catLabel = localSkill?.category_label || mainRef?.category_label;
    let scope = localSkill?.scope || "shared";

    for (const dev of allDevices) {
      const ds = (dev.skills || []).find((s) => s.name === name);
      if (ds) {
        if (!desc) desc = ds.description || "";
        if (isWorkOnlySkill(ds)) {
          scope = "work_only";
          cat = "ant_work";
          catLabel = "蚂蚁专属";
        } else if (!cat) {
          [cat, catLabel] = ds.category && ds.category_label
            ? [ds.category, ds.category_label]
            : classifySkillCategory(name, desc);
        }
        byDevice[dev.device.id] = {
          installed: true,
          content_sha_short: ds.content_sha_short,
          mtime: ds.mtime,
          github_synced: Boolean(ds.github_synced),
          mounts: ds.mounts,
        };
      }
    }
    if (!cat) [cat, catLabel] = classifySkillCategory(name, desc);
    if (cat === "ant_work" || catLabel === "蚂蚁专属") scope = "work_only";

    // Authoritative baseline: origin/main unless a device has a strictly newer unpushed change
    let canonicalSha = mainRef?.content_sha_short || null;
    let canonicalAt = mainRef?.github_at || null;
    let canonicalSource = mainRef ? "origin/main" : "latest_device";
    let githubSynced = Boolean(mainRef);
    if (mainRef) {
      for (const dInfo of Object.values(byDevice)) {
        if (
          dInfo.content_sha_short &&
          dInfo.content_sha_short !== canonicalSha &&
          !dInfo.github_synced &&
          isoSortKey(dInfo.mtime) > isoSortKey(canonicalAt)
        ) {
          canonicalSha = dInfo.content_sha_short;
          canonicalAt = dInfo.mtime;
          canonicalSource = "device_ahead";
          githubSynced = false;
        }
      }
    } else {
      const latestDev = Object.values(byDevice).sort((a, b) => isoSortKey(b.mtime) - isoSortKey(a.mtime))[0];
      canonicalSha = latestDev?.content_sha_short || null;
      canonicalAt = latestDev?.mtime || null;
    }

    return {
      name,
      description: desc || "共享技能",
      category: cat,
      category_label: catLabel,
      scope,
      github_synced: githubSynced,
      github_at: mainRef?.github_at || localSkill?.github_at || null,
      origin_sha_short: mainRef?.content_sha_short || null,
      origin_at: mainRef?.github_at || null,
      canonical_sha_short: canonicalSha,
      canonical_at: canonicalAt,
      canonical_source: canonicalSource,
      local: localSkill,
      by_device: byDevice,
    };
  });

  // Cross-device automation diff union
  const autoMap = new Map();
  for (const dev of allDevices) {
    for (const a of dev.automations || []) {
      const key = `${a.agent}:${a.id}`;
      if (!autoMap.has(key)) {
        autoMap.set(key, {
          id: a.id,
          agent: a.agent,
          agent_label: a.agent_label,
          name: a.name || a.short_name || a.id,
          short_name: a.short_name || a.name,
          short_desc: a.short_desc || "",
          schedule_human: a.schedule_human || "—",
          category: a.category || "sync",
          category_label: a.category_label || "同步与维护",
          one_time: Boolean(a.one_time),
          presence: {},
        });
      }
      autoMap.get(key).presence[dev.device.id] = {
        status: a.status,
        schedule_human: a.schedule_human,
        last_run_at: a.last_run_at,
        syncs_github: Boolean(a.syncs_github),
      };
    }
  }

  return {
    generated_at: toShanghaiIso(new Date()),
    runtime_mode: "cloud",
    data_source: "github_live",
    live_sync_enabled: true,
    repo: {
      name: repoName,
      remote_head_sha: mainCommit?.sha || "",
      remote_head_at: mainCommit?.at || null,
      rules_github_at: mainRulesAt,
    },
    local_device: localDevice,
    devices: allDevices,
    cross_device_diff: {
      rules_baseline: rulesBaseline,
      rules_versions: rulesVersions,
      unified_skills: unifiedSkills,
      automation_diffs: [...autoMap.values()],
    },
    onboard_prompt: buildOnboardPrompt(repoName) || fallbackBundle?.state?.onboard_prompt || "",
  };
}

async function fetchLiveFromGitHub(token, fallbackBundle) {
  const repoName = (process.env.GITHUB_REPO || "lukecao7/codex-workbuddy-skills").trim();
  const base = `https://api.github.com/repos/${repoName}`;

  const [mainCommitRaw, mainTreeRaw, skillsDirRaw, rulesFileRaw, rulesCommitsRaw, devicesDirRaw] = await Promise.all([
    ghJson(`${base}/commits/main`, token),
    ghJson(`${base}/git/trees/main?recursive=1`, token).catch(() => null),
    ghJson(`${base}/contents/skills?ref=main`, token).catch(() => []),
    ghJson(`${base}/contents/rules/AGENTS.global.md?ref=main`, token).catch(() => null),
    ghJson(`${base}/commits?path=rules/AGENTS.global.md&sha=main&per_page=1`, token).catch(() => []),
    ghJson(`${base}/contents/devices?ref=sync-ledger`, token).catch(() => []),
  ]);

  const mainCommit = {
    sha: String(mainCommitRaw?.sha || "").slice(0, 7),
    at: toShanghaiIso(mainCommitRaw?.commit?.committer?.date || mainCommitRaw?.commit?.author?.date),
  };

  const mainRulesMd = decodeBase64Content(rulesFileRaw);
  const mainRulesAt = toShanghaiIso(
    rulesCommitsRaw?.[0]?.commit?.committer?.date || rulesCommitsRaw?.[0]?.commit?.author?.date
  );

  // Group all non-ignored blob entries under skills/<name>/* so we compute exact directory SHA matching scanner.py
  const treeBlobsBySkill = new Map();
  for (const node of mainTreeRaw?.tree || []) {
    if (!node || node.type !== "blob" || typeof node.path !== "string") continue;
    if (!node.path.startsWith("skills/")) continue;
    const parts = node.path.split("/");
    if (parts.length < 3) continue;
    const sname = parts[1];
    const rel = parts.slice(2).join("/");
    if (isIgnoredSkillRel(rel)) continue;
    if (!treeBlobsBySkill.has(sname)) treeBlobsBySkill.set(sname, []);
    treeBlobsBySkill.get(sname).push({ rel, sha: node.sha });
  }

  const skillEntries = Array.isArray(skillsDirRaw)
    ? skillsDirRaw.filter((e) => e && e.type === "dir" && !e.name.startsWith("."))
    : [];

  const mainSkills = new Map();
  const details = {};

  await Promise.all(
    skillEntries.map(async (entry) => {
      const blobs = treeBlobsBySkill.get(entry.name) || [];
      const [commitsRaw, blobDataList] = await Promise.all([
        ghJson(
          `${base}/commits?path=skills/${encodeURIComponent(entry.name)}&sha=main&per_page=1`,
          token
        ).catch(() => []),
        blobs.length && blobs.length <= 100
          ? Promise.all(
              blobs.map(async (b) => {
                const raw = await ghJson(`${base}/git/blobs/${b.sha}`, token).catch(() => null);
                return { rel: b.rel, buf: decodeBase64Buffer(raw) };
              })
            )
          : ghJson(`${base}/contents/skills/${encodeURIComponent(entry.name)}/SKILL.md?ref=main`, token)
              .then((raw) => [{ rel: "SKILL.md", buf: decodeBase64Buffer(raw) }])
              .catch(() => []),
      ]);
      const skillMdItem = blobDataList.find((x) => x.rel === "SKILL.md");
      const md = skillMdItem ? skillMdItem.buf.toString("utf8") : "";
      const desc = extractFrontmatterDescription(md);
      const [category, categoryLabel] = classifySkillCategory(entry.name, desc);
      const githubAt = toShanghaiIso(
        commitsRaw?.[0]?.commit?.committer?.date || commitsRaw?.[0]?.commit?.author?.date
      );
      const shaShort = blobDataList.length
        ? computeSkillDirHash(blobDataList)
        : crypto.createHash("sha256").update(md, "utf8").digest("hex").slice(0, 10);
      const fileNames = blobDataList.map((x) => x.rel).sort();
      mainSkills.set(entry.name, {
        name: entry.name,
        description: desc,
        category,
        category_label: categoryLabel,
        github_at: githubAt,
        content_sha_short: shaShort,
      });
      details[`skill:${entry.name}`] = {
        title: entry.name,
        subtitle: desc,
        updated_at: githubAt,
        markdown: md || "暂无详细内容",
        files: fileNames.length ? fileNames : ["SKILL.md"],
        file_count: fileNames.length || 1,
      };
    })
  );

  if (mainRulesMd) {
    details["rule:global-rules"] = {
      title: "全局协作规则（AGENTS.md）",
      subtitle: "单一真源：跨电脑与各 AI 客户端共享",
      updated_at: mainRulesAt,
      markdown: mainRulesMd,
      files: ["rules/AGENTS.global.md"],
      file_count: 1,
    };
  }

  const deviceEntries = Array.isArray(devicesDirRaw)
    ? devicesDirRaw.filter((e) => e && e.type === "file" && e.name.endsWith(".json"))
    : [];

  const ledgerDevices = (
    await Promise.all(
      deviceEntries.map(async (entry) => {
        const fileObj = await ghJson(
          `${base}/contents/devices/${encodeURIComponent(entry.name)}?ref=sync-ledger`,
          token
        ).catch(() => null);
        const text = decodeBase64Content(fileObj);
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      })
    )
  ).filter(Boolean);

  const state = buildMergedCloudState({
    repoName,
    mainCommit,
    mainSkills,
    mainRulesMd,
    mainRulesAt,
    ledgerDevices,
    fallbackBundle,
  });

  // Add device-only skill details from ledger if not on GitHub main yet
  for (const u of state.cross_device_diff.unified_skills) {
    const key = `skill:${u.name}`;
    if (!details[key]) {
      const workOnly = isWorkOnlySkill(u);
      details[key] = {
        title: u.name,
        subtitle: workOnly
          ? `蚂蚁专属（仅 Work Mac）· ${u.description || "公司内部专用技能"}`
          : `${u.description || "终端独有技能"}（尚未上传至 GitHub 私有库）`,
        updated_at: u.canonical_at || u.github_at || null,
        markdown: workOnly
          ? `### ${u.name}\n\n${u.description || "公司内部专用技能"}\n\n- **适用范围**：仅 Work Mac 内部使用，不同步至 Home Mac 与共享私有库。`
          : `### ${u.name}\n\n${u.description || "该技能目前仅存在于部分已接入终端，尚未上传到 GitHub 私有库。"}\n\n- 状态：待从所在电脑推送至 \`main\` 分支。`,
        files: [],
        file_count: 0,
      };
    }
  }

  // Add sanitized task details from ledger devices so clicking any task row renders cleanly
  for (const dev of state.devices || []) {
    for (const a of dev.automations || []) {
      const tkey = `task:${a.id}`;
      if (!details[tkey]) {
        const statusText = a.status === "ACTIVE" ? "运行中" : "已暂停";
        const targetsLine = (a.targets || []).length ? `- 作用目录：${a.targets.map((t) => `\`${t}\``).join("、")}\n` : "";
        const reposLine = (a.repos || []).length ? `- 关联仓库：${a.repos.map((r) => `\`${r}\``).join("、")}\n` : "";
        details[tkey] = {
          title: a.short_name || a.name || a.id,
          subtitle: `${a.agent_label || "Codex"} · ${a.schedule_human || "未设置周期"}`,
          updated_at: a.last_run_at || null,
          markdown:
            `### 任务概览\n\n${a.short_desc || "自动运行任务"}\n\n` +
            `- 当前状态：${statusText}\n` +
            `- 执行周期：${a.schedule_human || "—"}\n` +
            targetsLine +
            reposLine +
            `- 隐私说明：云端只保存脱敏元信息，不含提示词正文或凭据。`,
          files: [],
          file_count: 0,
        };
      }
    }
  }

  return { state, details };
}

export async function loadCloudBoard({ refresh = false } = {}) {
  const fallbackBundle = loadBundledData();
  const token = (process.env.GITHUB_READ_TOKEN || "").trim();

  if (token) {
    const now = Date.now();
    if (!refresh && liveCache.state && now - liveCache.ts < CACHE_TTL_MS) {
      return { state: liveCache.state, details: liveCache.details };
    }
    try {
      const live = await fetchLiveFromGitHub(token, fallbackBundle);
      liveCache = { ts: now, state: live.state, details: live.details };
      return live;
    } catch (err) {
      if (fallbackBundle) {
        return {
          state: {
            ...fallbackBundle.state,
            runtime_mode: "cloud",
            data_source: "cloud_snapshot_fallback",
            live_sync_error: String(err.message || "GitHub 拉取失败，已回退至最近快照"),
          },
          details: fallbackBundle.details || {},
        };
      }
      throw err;
    }
  }

  if (!fallbackBundle) {
    throw new Error("Cloud snapshot bundle missing");
  }
  return {
    state: {
      ...fallbackBundle.state,
      runtime_mode: "cloud",
      data_source: "cloud_snapshot",
      live_sync_enabled: false,
    },
    details: fallbackBundle.details || {},
  };
}
