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

function decodeBase64Content(obj) {
  if (!obj || !obj.content) return "";
  return Buffer.from(String(obj.content).replace(/\n/g, ""), "base64").toString("utf8");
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
    ? crypto.createHash("sha256").update(mainRulesMd, "utf8").digest("hex").slice(0, 12)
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
      return {
        name: s.name,
        description: s.description || mainRef?.description || "共享技能",
        category: cat,
        category_label: catLabel,
        content_sha_short: s.content_sha_short || mainRef?.content_sha_short || "",
        mtime: toShanghaiIso(s.mtime) || mainRef?.github_at || null,
        github_synced: mainRef ? true : Boolean(s.github_synced),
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
          in_git_repo: Boolean(mainRulesMd) || Boolean(raw.rules?.source_in_git_repo),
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

    for (const dev of allDevices) {
      const ds = (dev.skills || []).find((s) => s.name === name);
      if (ds) {
        if (!desc) desc = ds.description || "";
        if (!cat) {
          [cat, catLabel] = classifySkillCategory(name, desc);
        }
        byDevice[dev.device.id] = {
          installed: true,
          content_sha_short: ds.content_sha_short,
          mtime: ds.mtime,
          github_synced: ds.github_synced,
          mounts: ds.mounts,
        };
      }
    }
    if (!cat) [cat, catLabel] = classifySkillCategory(name, desc);

    return {
      name,
      description: desc || "共享技能",
      category: cat,
      category_label: catLabel,
      github_synced: Boolean(mainRef) || Boolean(localSkill?.github_synced),
      github_at: mainRef?.github_at || localSkill?.github_at || null,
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
      unified_skills: unifiedSkills,
      automation_diffs: [...autoMap.values()],
    },
    onboard_prompt: fallbackBundle?.state?.onboard_prompt || "",
  };
}

async function fetchLiveFromGitHub(token, fallbackBundle) {
  const repoName = (process.env.GITHUB_REPO || "lukecao7/codex-workbuddy-skills").trim();
  const base = `https://api.github.com/repos/${repoName}`;

  const [mainCommitRaw, skillsDirRaw, rulesFileRaw, rulesCommitsRaw, devicesDirRaw] = await Promise.all([
    ghJson(`${base}/commits/main`, token),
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

  const skillEntries = Array.isArray(skillsDirRaw)
    ? skillsDirRaw.filter((e) => e && e.type === "dir" && !e.name.startsWith("."))
    : [];

  const mainSkills = new Map();
  const details = {};

  await Promise.all(
    skillEntries.map(async (entry) => {
      const [mdRaw, commitsRaw] = await Promise.all([
        ghJson(`${base}/contents/skills/${encodeURIComponent(entry.name)}/SKILL.md?ref=main`, token).catch(() => null),
        ghJson(
          `${base}/commits?path=skills/${encodeURIComponent(entry.name)}&sha=main&per_page=1`,
          token
        ).catch(() => []),
      ]);
      const md = decodeBase64Content(mdRaw);
      const desc = extractFrontmatterDescription(md);
      const [category, categoryLabel] = classifySkillCategory(entry.name, desc);
      const githubAt = toShanghaiIso(
        commitsRaw?.[0]?.commit?.committer?.date || commitsRaw?.[0]?.commit?.author?.date
      );
      const shaShort = crypto.createHash("sha256").update(md, "utf8").digest("hex").slice(0, 10);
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
        files: ["SKILL.md"],
        file_count: 1,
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
      details[key] = {
        title: u.name,
        subtitle: `${u.description || "终端独有技能"}（尚未上传至 GitHub 私有库）`,
        updated_at: u.github_at || null,
        markdown: `### ${u.name}\n\n${u.description || "该技能目前仅存在于部分已接入终端，尚未上传到 GitHub 私有库。"}\n\n- 状态：待从所在电脑推送至 \`main\` 分支。`,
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
