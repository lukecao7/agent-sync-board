import crypto from "node:crypto";
import { buildDemoBoard, buildPublicPrompts, DEFAULT_BOARD_ORIGIN } from "./demo-data.mjs";

const CACHE_TTL_MS = 15_000;
let liveCache = { ts: 0, repo: "", state: null, details: null };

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

export function classifySkillCategory(name, desc = "") {
  const blob = `${name} ${desc}`.toLowerCase();
  if (/(design|chart|graph|visual|ui|ux|css|figma|视觉|图表|排版|网页|设计)/.test(blob)) {
    return ["visual", "视觉与设计"];
  }
  if (/(write|writing|speak|doc|prd|translate|表达|写作|改稿|翻译|文档|产品)/.test(blob)) {
    return ["writing", "表达与文档"];
  }
  if (/(review|test|debug|git|deploy|code|sql|api|研发|代码|测试|发布|构建)/.test(blob)) {
    return ["engineering", "研发与工程"];
  }
  return ["workflow", "工作流与效率"];
}

export function extractFrontmatterDescription(md, fallback = "共享技能") {
  const text = String(md || "");
  const fm = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (fm) {
    const m = fm[1].match(/^description\s*:\s*(.+)$/m);
    if (m) return m[1].trim().replace(/^["']|["']$/g, "");
  }
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t && !t.startsWith("#") && !t.startsWith("---")) return t.slice(0, 60);
  }
  return fallback;
}

export function parseGlobalRuleDigest(md) {
  const bullets = [];
  for (const raw of String(md || "").split("\n")) {
    const m = raw.match(/^\s*[-*]\s+(.+)$/);
    if (m) bullets.push(m[1].trim());
  }
  const groups = [
    { topic: "表达与语言", items: [] },
    { topic: "协作与授权", items: [] },
    { topic: "工程与交付", items: [] },
    { topic: "其他规则", items: [] },
  ];
  for (const b of bullets) {
    const low = b.toLowerCase();
    if (/(中文|英文|简洁|结论|表达|语气|格式|concise|language|tone)/.test(low)) {
      groups[0].items.push(b);
    } else if (/(授权|确认|询问|范围|停止|边界|ask|confirm|permission)/.test(low)) {
      groups[1].items.push(b);
    } else if (/(测试|验证|提交|pr|git|代码|最简|根因|交付|test|verify|commit)/.test(low)) {
      groups[2].items.push(b);
    } else {
      groups[3].items.push(b);
    }
  }
  return groups.filter((g) => g.items.length > 0);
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

function decodeBase64Buffer(obj) {
  if (!obj || !obj.content) return Buffer.alloc(0);
  return Buffer.from(String(obj.content).replace(/\n/g, ""), "base64");
}

function decodeBase64Content(obj) {
  return decodeBase64Buffer(obj).toString("utf8");
}

function isoSortKey(iso) {
  if (!iso) return 0;
  const ms = Date.parse(String(iso));
  return Number.isNaN(ms) ? 0 : ms;
}

async function ghJson(url, token) {
  const res = await fetch(url, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-sync-board",
    },
  });
  if (!res.ok) {
    const err = new Error(`GitHub API ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function resolveDeviceDisplayName(raw, override) {
  if (!override || typeof override !== "object") return null;
  const newName = String(override.display_name || "").trim();
  if (!newName || newName.length > 40) return null;
  const dev = raw?.device || {};
  const devUpdated = isoSortKey(dev.display_name_updated_at);
  const ovUpdated = isoSortKey(override.updated_at);
  if (devUpdated) return ovUpdated > devUpdated ? newName : null;
  const currentName = String(dev.display_name || "").trim();
  const replaced = new Set((override.replaced_names || []).map((x) => String(x || "").trim()).filter(Boolean));
  if (!currentName || currentName === newName || replaced.has(currentName)) return newName;
  const scanned = isoSortKey(raw?.timestamps?.scanned_at);
  if (!scanned || ovUpdated >= scanned) return newName;
  return null;
}

export function buildMergedCloudState({
  repoName,
  mainCommit,
  mainSkills,
  mainRulesMd,
  mainRulesAt,
  ledgerDevices,
  deviceNames = {},
  boardOrigin = DEFAULT_BOARD_ORIGIN,
}) {
  const primaryHint = (process.env.PRIMARY_DEVICE_ID || "").toLowerCase();
  const sortedDevices = [...ledgerDevices].sort((a, b) => {
    const aid = String(a?.device?.id || "").toLowerCase();
    const bid = String(b?.device?.id || "").toLowerCase();
    if (primaryHint) {
      const aPri = aid === primaryHint ? 0 : 1;
      const bPri = bid === primaryHint ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
    }
    return aid.localeCompare(bid);
  });

  const rulesSha = mainRulesMd
    ? crypto.createHash("sha256").update(mainRulesMd.trim(), "utf8").digest("hex").slice(0, 12)
    : "";

  const allDevices = sortedDevices.map((raw, idx) => {
    const clients = Array.isArray(raw.clients) && raw.clients.length
      ? raw.clients
      : [{ id: "claude_code", name: "Claude Code", installed: true, rules_status: "synced" }];
    const installedIds = new Set(clients.filter((c) => c.installed !== false).map((c) => c.id));

    const skills = (raw.skills || []).map((s) => {
      const mainRef = mainSkills.get(s.name);
      const isLocalOnly = s.scope === "local_only" || s.sensitivity?.local_only === true;
      const [cat, catLabel] = isLocalOnly
        ? ["local_only", "仅本机保留"]
        : s.category && s.category_label
        ? [s.category, s.category_label]
        : classifySkillCategory(s.name, s.description || mainRef?.description || "");
      const mounts = {};
      for (const cid of installedIds) {
        if (s.mounts && s.mounts[cid]) mounts[cid] = s.mounts[cid];
        else if (Array.isArray(s.apps)) mounts[cid] = s.apps.includes(cid) ? "symlink_ok" : "missing";
        else mounts[cid] = "symlink_ok";
      }
      return {
        name: s.name,
        description: s.description || mainRef?.description || "共享技能",
        category: cat,
        category_label: catLabel,
        scope: isLocalOnly ? "local_only" : "shared",
        sensitivity: s.sensitivity || { local_only: isLocalOnly, auto_detected: false, reasons: [], reason_summary: "" },
        content_sha_short: s.content_sha_short || mainRef?.content_sha_short || "",
        mtime: toShanghaiIso(s.mtime) || mainRef?.github_at || null,
        github_synced: isLocalOnly
          ? false
          : mainRef
          ? s.content_sha_short === mainRef.content_sha_short || Boolean(s.github_synced)
          : Boolean(s.github_synced),
        github_at: mainRef?.github_at || toShanghaiIso(s.github_at) || null,
        mounts,
      };
    });

    const devSrc = raw.rules?.canonical_source || {
      sha256_short: raw.rules?.source_sha256_short || rulesSha,
      mtime: toShanghaiIso(raw.rules?.source_mtime) || mainRulesAt,
      in_git_repo: Boolean(rulesSha && (raw.rules?.source_sha256_short === rulesSha || raw.rules?.source_in_git_repo)),
    };

    const devId = raw.device?.id || `device-${idx + 1}`;
    const resolvedName = resolveDeviceDisplayName(raw, deviceNames?.[devId]);
    const displayName = resolvedName || raw.device?.display_name || raw.device?.id || `电脑 ${idx + 1}`;
    const shortLabel = resolvedName || raw.device?.short_label || displayName;

    return {
      schema_version: raw.schema_version || "2.0",
      device: {
        id: devId,
        display_name: displayName,
        short_label: shortLabel,
        platform: raw.device?.platform || "macOS",
      },
      timestamps: { scanned_at: toShanghaiIso(raw.timestamps?.scanned_at) },
      repo: { enabled: true, name: repoName, head_sha: mainCommit?.sha || "" },
      rules: {
        canonical_source: devSrc,
        all_installed_targets_synced: raw.rules?.all_installed_targets_synced !== false,
        digest: mainRulesMd ? parseGlobalRuleDigest(mainRulesMd) : raw.rules?.digest || [],
      },
      clients,
      skills,
      automations: (raw.automations || []).map((a) => ({
        ...a,
        status: String(a.status || "ACTIVE").toUpperCase(),
        one_time: Boolean(a.one_time),
        last_run_at: toShanghaiIso(a.last_run_at),
      })),
    };
  });

  const localDevice = allDevices[0] || {
    device: { id: "primary", display_name: "Device 1", short_label: "Device 1", platform: "macOS" },
    clients: [],
    rules: { canonical_source: { sha256_short: rulesSha, mtime: mainRulesAt, in_git_repo: Boolean(rulesSha) }, digest: parseGlobalRuleDigest(mainRulesMd) },
    skills: [],
    automations: [],
  };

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
      if (rv.sha_short && rv.sha_short !== rulesCanonSha && !rv.in_git_repo && isoSortKey(rv.mtime) > isoSortKey(rulesCanonAt)) {
        rulesCanonSha = rv.sha_short;
        rulesCanonAt = rv.mtime;
        rulesCanonSource = "device_ahead";
      }
    }
  }

  const skillNames = new Set(mainSkills.keys());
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
    let sensitivity = localSkill?.sensitivity || { local_only: false, auto_detected: false, reasons: [], reason_summary: "" };

    for (const dev of allDevices) {
      const ds = (dev.skills || []).find((s) => s.name === name);
      if (ds) {
        if (!desc) desc = ds.description || "";
        if (ds.scope === "local_only") {
          scope = "local_only";
          cat = "local_only";
          catLabel = "仅本机保留";
          if (ds.sensitivity) sensitivity = ds.sensitivity;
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

    let canonicalSha = mainRef?.content_sha_short || null;
    let canonicalAt = mainRef?.github_at || null;
    let canonicalSource = mainRef ? "origin/main" : "latest_device";
    let githubSynced = Boolean(mainRef && scope !== "local_only");
    if (mainRef && scope !== "local_only") {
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
      sensitivity,
      github_synced: githubSynced,
      github_at: mainRef?.github_at || null,
      origin_sha_short: mainRef?.content_sha_short || null,
      origin_at: mainRef?.github_at || null,
      canonical_sha_short: canonicalSha,
      canonical_at: canonicalAt,
      canonical_source: canonicalSource,
      local: localSkill,
      by_device: byDevice,
    };
  });

  return {
    generated_at: toShanghaiIso(new Date()),
    runtime_mode: "cloud",
    data_source: "github_live",
    is_demo: false,
    cross_device_enabled: true,
    github_enabled: true,
    board_origin: boardOrigin,
    repo: { enabled: true, name: repoName, remote_head_sha: mainCommit?.sha || "", remote_head_at: mainCommit?.at || null },
    local_device: localDevice,
    devices: allDevices,
    cross_device_diff: {
      rules_baseline: {
        canonical_sha_short: rulesCanonSha,
        canonical_at: rulesCanonAt,
        canonical_source: rulesCanonSource,
        origin_sha_short: rulesSha || null,
        origin_at: mainRulesAt || null,
        in_origin_main: Boolean(rulesSha),
      },
      rules_versions: rulesVersions,
      unified_skills: unifiedSkills,
    },
    prompts: buildPublicPrompts(boardOrigin, repoName),
  };
}

async function fetchLiveFromGitHub(repoName, token, boardOrigin) {
  const base = `https://api.github.com/repos/${repoName}`;
  const [mainCommitRaw, mainTreeRaw, skillsDirRaw, rulesFileRaw, rulesCommitsRaw, devicesDirRaw, deviceNamesRaw] = await Promise.all([
    ghJson(`${base}/commits/main`, token),
    ghJson(`${base}/git/trees/main?recursive=1`, token).catch(() => null),
    ghJson(`${base}/contents/skills?ref=main`, token).catch(() => []),
    ghJson(`${base}/contents/rules/AGENTS.global.md?ref=main`, token).catch(() => null),
    ghJson(`${base}/commits?path=rules/AGENTS.global.md&sha=main&per_page=1`, token).catch(() => []),
    ghJson(`${base}/contents/devices?ref=sync-ledger`, token).catch(() => []),
    ghJson(`${base}/contents/device-names.json?ref=sync-ledger`, token).catch(() => null),
  ]);

  const mainCommit = {
    sha: String(mainCommitRaw?.sha || "").slice(0, 7),
    at: toShanghaiIso(mainCommitRaw?.commit?.committer?.date || mainCommitRaw?.commit?.author?.date),
  };
  const mainRulesMd = decodeBase64Content(rulesFileRaw);
  const mainRulesAt = toShanghaiIso(rulesCommitsRaw?.[0]?.commit?.committer?.date || rulesCommitsRaw?.[0]?.commit?.author?.date);

  const treeBlobsBySkill = new Map();
  for (const node of mainTreeRaw?.tree || []) {
    if (!node || node.type !== "blob" || typeof node.path !== "string" || !node.path.startsWith("skills/")) continue;
    const parts = node.path.split("/");
    if (parts.length < 3) continue;
    const sname = parts[1];
    const rel = parts.slice(2).join("/");
    if (isIgnoredSkillRel(rel)) continue;
    if (!treeBlobsBySkill.has(sname)) treeBlobsBySkill.set(sname, []);
    treeBlobsBySkill.get(sname).push({ rel, sha: node.sha });
  }

  const skillEntries = Array.isArray(skillsDirRaw) ? skillsDirRaw.filter((e) => e && e.type === "dir" && !e.name.startsWith(".")) : [];
  const mainSkills = new Map();
  const details = {};

  await Promise.all(
    skillEntries.map(async (entry) => {
      const blobs = treeBlobsBySkill.get(entry.name) || [];
      const [commitsRaw, blobDataList] = await Promise.all([
        ghJson(`${base}/commits?path=skills/${encodeURIComponent(entry.name)}&sha=main&per_page=1`, token).catch(() => []),
        blobs.length && blobs.length <= 25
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
      const githubAt = toShanghaiIso(commitsRaw?.[0]?.commit?.committer?.date || commitsRaw?.[0]?.commit?.author?.date);
      const shaShort = blobDataList.length
        ? computeSkillDirHash(blobDataList)
        : crypto.createHash("sha256").update(md, "utf8").digest("hex").slice(0, 10);
      mainSkills.set(entry.name, { name: entry.name, description: desc, category, category_label: categoryLabel, github_at: githubAt, content_sha_short: shaShort });
      details[`skill:${entry.name}`] = {
        title: entry.name,
        subtitle: desc,
        updated_at: githubAt,
        markdown: md || "暂无详细内容",
        files: blobDataList.map((x) => x.rel).sort(),
        file_count: blobDataList.length || 1,
      };
    })
  );

  if (mainRulesMd) {
    details["rule:global-rules"] = {
      title: "全局协作规则",
      subtitle: `${repoName} · rules/AGENTS.global.md`,
      updated_at: mainRulesAt,
      markdown: mainRulesMd,
      files: ["rules/AGENTS.global.md"],
      file_count: 1,
    };
  }

  const deviceEntries = Array.isArray(devicesDirRaw) ? devicesDirRaw.filter((e) => e && e.type === "file" && e.name.endsWith(".json")) : [];
  const ledgerDevices = (
    await Promise.all(
      deviceEntries.map(async (entry) => {
        const fileObj = await ghJson(`${base}/contents/devices/${encodeURIComponent(entry.name)}?ref=sync-ledger`, token).catch(() => null);
        try {
          return JSON.parse(decodeBase64Content(fileObj));
        } catch {
          return null;
        }
      })
    )
  ).filter(Boolean);

  let deviceNames = {};
  if (deviceNamesRaw?.content) {
    try {
      const parsedNames = JSON.parse(decodeBase64Content(deviceNamesRaw));
      if (parsedNames?.names && typeof parsedNames.names === "object") deviceNames = parsedNames.names;
    } catch {
      deviceNames = {};
    }
  }

  const state = buildMergedCloudState({ repoName, mainCommit, mainSkills, mainRulesMd, mainRulesAt, ledgerDevices, deviceNames, boardOrigin });
  return { state, details };
}

export async function loadCloudBoard({ refresh = false, forceDemo = false, boardOrigin = DEFAULT_BOARD_ORIGIN } = {}) {
  if (forceDemo) {
    return buildDemoBoard(boardOrigin);
  }
  const token = (process.env.GITHUB_READ_TOKEN || "").trim();
  const repoName = (process.env.GITHUB_REPO || "").trim();

  if (token && repoName) {
    const now = Date.now();
    if (!refresh && liveCache.state && liveCache.repo === repoName && now - liveCache.ts < CACHE_TTL_MS) {
      return { state: liveCache.state, details: liveCache.details };
    }
    const live = await fetchLiveFromGitHub(repoName, token, boardOrigin);
    liveCache = { ts: now, repo: repoName, state: live.state, details: live.details };
    return live;
  }

  return buildDemoBoard(boardOrigin);
}
