(() => {
  const APP_VERSION = "2.0.0";
  const params = new URLSearchParams(window.location.search);
  const initTab = params.get("tab");
  const DEFAULT_BOARD_ORIGIN = "https://agentsync.vip";
  const HELPER_PORT = "4392";
  const isLocalHostOrigin =
    window.location.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(window.location.hostname);
  const DEFAULT_HELPER_BASE = `http://127.0.0.1:${HELPER_PORT}`;
  let HELPER_BASE = isLocalHostOrigin ? window.location.origin : DEFAULT_HELPER_BASE;

  const LS_DEVICE_KEY = "agent_sync_current_device_id";
  const LS_BYO_KEY = "agent_sync_byo_github_v1";
  const LS_THEME_KEY = "agent_sync_theme";
  const AUTO_REFRESH_DEBOUNCE_MS = 5000;
  const TAB_STALE_MS = 15000;
  const HELPER_COOLDOWN_MS = 12000;

  const APP_DISPLAY = {
    claude_code: "Claude Code",
    cursor: "Cursor",
    codex: "Codex",
    antigravity: "Antigravity",
    workbuddy: "WorkBuddy",
    openclaw: "OpenClaw",
    hermes: "Hermes",
    opencode: "OpenCode",
    windsurf: "Windsurf",
  };

  function trackEvent(name, props = {}) {
    try {
      if (typeof window.va === "function") {
        window.va("event", { name, ...props });
      }
    } catch {
      // ignore analytics errors
    }
  }

  function detectBrowserInfo() {
    const ua = navigator.userAgent || "";
    const isSafari = /Safari\//.test(ua) && !/(Chrome|Chromium|Edg|OPR|Firefox|CriOS|FxiOS)/.test(ua);
    let browser = "Unknown";
    if (/Edg\/(\d+)/.test(ua)) browser = `Edge ${RegExp.$1}`;
    else if (/Chrome\/(\d+)/.test(ua)) browser = `Chrome ${RegExp.$1}`;
    else if (/Firefox\/(\d+)/.test(ua)) browser = `Firefox ${RegExp.$1}`;
    else if (isSafari && /Version\/([\d.]+)/.test(ua)) browser = `Safari ${RegExp.$1}`;
    else if (isSafari) browser = "Safari";

    let os = "Unknown";
    if (/Mac OS X|Macintosh/.test(ua)) os = "macOS";
    else if (/Windows/.test(ua)) os = "Windows";
    else if (/iPhone|iPad/.test(ua)) os = "iOS";
    else if (/Android/.test(ua)) os = "Android";
    else if (/Linux/.test(ua)) os = "Linux";
    return { os, browser, isSafari };
  }

  const ENV_INFO = detectBrowserInfo();

  function readStorage(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeStorage(key, val) {
    try {
      if (val === null || val === undefined) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, val);
    } catch {
      // ignore storage errors
    }
  }

  const ui = {
    state: null,
    viewMode: "demo", // demo | local_single | local_multi | byo_github | cloud
    demoLayout: params.get("preview") === "multi" ? "multi" : "single",
    activeTab: ["skills", "rules", "tasks"].includes(initTab) ? initTab : "skills",
    skillSort: "category",
    showAllTasks: false,
    activeTaskDeviceId: null,
    userPickedTaskDevice: false,
    lastLoadedAt: 0,
    lastAutoTriggerAt: 0,
    lastHelperSyncAt: 0,
    loadingInFlight: false,
    helperConnected: false,
    helperSameOrigin: false,
    helperSyncing: false,
    helperToken: null,
    helperVersion: null,
    helperMode: "local",
    helperDeviceId: null,
    helperDisplayName: null,
    helperBoardOrigin: DEFAULT_BOARD_ORIGIN,
    helperCapabilities: [],
    byoDetails: {},
    byoUnlockedToken: null,
    byoRepo: null,
    pinnedDeviceId: readStorage(LS_DEVICE_KEY),
  };

  const elApp = document.getElementById("app");
  const elStickyChrome = document.getElementById("sticky-chrome");
  const elBrandBadge = document.getElementById("brand-badge");
  const elNavStrip = document.getElementById("nav-strip");
  const elNavTabs = document.getElementById("nav-tabs");
  const elNavExtra = document.getElementById("nav-extra");
  const elBtnRemoteView = document.getElementById("btn-remote-view");
  const elBtnOnboard = document.getElementById("btn-onboard");
  const elBtnCrossDevice = document.getElementById("btn-cross-device");
  const elBtnHelperStatus = document.getElementById("btn-helper-status");
  const elBtnTheme = document.getElementById("btn-theme");
  const elBtnFeedback = document.getElementById("btn-feedback");
  const elBtnLogout = document.getElementById("btn-logout");
  const elFooter = document.getElementById("footer");
  const elFooterSource = document.getElementById("footer-source");
  const elBtnFooterRemote = document.getElementById("btn-footer-remote");
  const elBtnFooterFeedback = document.getElementById("btn-footer-feedback");
  const elModal = document.getElementById("modal-backdrop");
  const elModalTitle = document.getElementById("modal-title");
  const elModalBody = document.getElementById("modal-body");
  const elBtnCloseModal = document.getElementById("btn-close-modal");

  const SVG_CHECK =
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.2 8.4L6.5 11.7L12.8 4.8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const SVG_CROSS =
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.2 4.2L11.8 11.8M11.8 4.2L4.2 11.8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  const SVG_SUN =
    '<svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="3.6" stroke="currentColor" stroke-width="1.7"/><path d="M10 2.2V4.1M10 15.9V17.8M2.2 10H4.1M15.9 10H17.8M4.5 4.5L5.8 5.8M14.2 14.2L15.5 15.5M15.5 4.5L14.2 5.8M5.8 14.2L4.5 15.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  const SVG_MOON =
    '<svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M16.5 11.8A6.8 6.8 0 0 1 8.2 3.5a6.8 6.8 0 1 0 8.3 8.3Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function getActiveTheme() {
    const cur = document.documentElement.dataset.theme;
    if (cur === "dark" || cur === "light") return cur;
    const saved = readStorage(LS_THEME_KEY);
    if (saved === "dark" || saved === "light") return saved;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function applyTheme(theme, { persist = false } = {}) {
    const next = theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    if (persist) writeStorage(LS_THEME_KEY, next);
    if (elBtnTheme) {
      elBtnTheme.innerHTML = next === "dark" ? SVG_SUN : SVG_MOON;
      const lbl = next === "dark" ? "切换浅色模式" : "切换暗夜模式";
      elBtnTheme.setAttribute("aria-label", lbl);
      elBtnTheme.setAttribute("title", lbl);
    }
  }

  applyTheme(getActiveTheme(), { persist: false });
  elBtnTheme?.addEventListener("click", () => {
    const next = getActiveTheme() === "dark" ? "light" : "dark";
    applyTheme(next, { persist: true });
    trackEvent("toggle_theme", { theme: next });
  });
  if (window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener?.("change", (e) => {
      if (!readStorage(LS_THEME_KEY)) {
        applyTheme(e.matches ? "dark" : "light", { persist: false });
      }
    });
  }

  function esc(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtDate(iso) {
    if (!iso) return "—";
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (!m) return String(iso);
    return `${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
  }

  function fmtDateHtml(iso) {
    if (!iso) return '<span class="mark-dash">—</span>';
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (!m) return `<span class="tnum">${esc(iso)}</span>`;
    return `<span class="dt-cell"><span class="dt-day">${m[2]}-${m[3]}</span><span class="dt-hm">${m[4]}:${m[5]}</span></span>`;
  }

  function fmtShortDay(iso) {
    if (!iso) return "";
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (!m) return String(iso);
    return `${m[2]}-${m[3]}`;
  }

  function isoMs(iso) {
    if (!iso) return 0;
    const ms = Date.parse(String(iso));
    return Number.isNaN(ms) ? 0 : ms;
  }

  function pickLatestIso(isos) {
    const valid = isos.filter((x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}T/.test(x));
    if (!valid.length) return null;
    return valid.sort().pop();
  }

  function checkMark(note = "") {
    return `<span class="mark mark-ok" title="已同步至最新">${SVG_CHECK}</span>${note ? `<span class="mark-sub">${esc(note)}</span>` : ""}`;
  }

  function errMark(label = "") {
    return `<span class="mark mark-err tnum">${SVG_CROSS}${label ? `<span>${esc(label)}</span>` : ""}</span>`;
  }

  function dashMark(title = "") {
    return `<span class="mark-dash"${title ? ` title="${esc(title)}"` : ""}>—</span>`;
  }

  function actionErrBtn(kind, id, label, action = "align_local", clientId = "") {
    const tipMap = {
      align_local: "点击预览并本机一键对齐（写入前自动备份）",
      pull: "点击预览并从 GitHub 同步到本机",
      push: "点击预览并确认上传到 GitHub",
    };
    const tip = tipMap[action] || "点击预览同步改动";
    return `<button class="action-err tnum" type="button" data-sync-action="${esc(action)}" data-sync-kind="${esc(kind)}" data-sync-id="${esc(id)}" data-sync-client="${esc(clientId)}" title="${esc(tip)}">${SVG_CROSS}<span>${esc(label)}</span></button>`;
  }

  function getPublicBoardOrigin() {
    if (!ui.helperSameOrigin && window.location.origin.startsWith("http")) {
      return window.location.origin;
    }
    return (ui.state?.board_origin || ui.helperBoardOrigin || DEFAULT_BOARD_ORIGIN).replace(/\/$/, "");
  }

  function isLocalOnlySkill(u) {
    return u?.scope === "local_only" || u?.sensitivity?.local_only === true;
  }

  function isSingleMachineView(data) {
    const state = data || ui.state;
    if (!state) return true;
    if (ui.viewMode === "demo") {
      return ui.demoLayout === "single";
    }
    if (ui.viewMode === "local_single") return true;
    const devs = state.devices || [];
    return !state.cross_device_enabled && !state.github_enabled && devs.length <= 1;
  }

  function canHelperAct(action) {
    return Boolean(
      ui.helperConnected &&
        ui.viewMode !== "demo" &&
        Array.isArray(ui.helperCapabilities) &&
        ui.helperCapabilities.includes(action)
    );
  }

  function getClientName(dev, cid) {
    const match = (dev?.clients || []).find((c) => c.id === cid);
    return match?.name || APP_DISPLAY[cid] || cid;
  }

  function getDeviceApps(dev, fallbackIds) {
    const installed = (dev?.clients || []).filter((c) => c.installed !== false).map((c) => c.id);
    return installed.length ? installed : fallbackIds;
  }

  function getCurrentDeviceId(data) {
    const state = data || ui.state;
    if (!state) return ui.helperDeviceId || ui.pinnedDeviceId || null;
    if (ui.helperConnected && ui.helperDeviceId) return ui.helperDeviceId;
    if (state.local_device?.device?.id && ui.viewMode.startsWith("local")) {
      return state.local_device.device.id;
    }
    return ui.pinnedDeviceId || state.local_device?.device?.id || null;
  }

  // -------------------------------------------------------------------------
  // Web Crypto AES-GCM Local-Only PIN Encryption (for Optional BYO-GitHub Lock)
  // -------------------------------------------------------------------------

  async function deriveAesKey(pin, saltBytes) {
    const enc = new TextEncoder();
    const keyMat = await window.crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveKey"]);
    return window.crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: saltBytes, iterations: 120000, hash: "SHA-256" },
      keyMat,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  function toB64(bytes) {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  function fromB64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function encryptSecretWithPin(secret, pin) {
    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(pin, salt);
    const ct = new Uint8Array(
      await window.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(secret))
    );
    return { v: 1, salt: toB64(salt), iv: toB64(iv), ct: toB64(ct) };
  }

  async function decryptSecretWithPin(blob, pin) {
    const key = await deriveAesKey(pin, fromB64(blob.salt));
    const pt = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(blob.iv) }, key, fromB64(blob.ct));
    return new TextDecoder().decode(pt);
  }

  function readByoConfig() {
    const raw = readStorage(LS_BYO_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && parsed.repo ? parsed : null;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Browser-Direct BYO-GitHub Loader (Zero Data Sent to Third-Party Server)
  // -------------------------------------------------------------------------

  async function ghBrowserJson(url, token) {
    const res = await fetch(url, {
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub API ${res.status}（请检查仓库名与只读 Token 权限）`);
    }
    return res.json();
  }

  function decodeB64Utf8(content) {
    const clean = String(content || "").replace(/\n/g, "");
    const bytes = fromB64(clean);
    return new TextDecoder("utf-8").decode(bytes);
  }

  function parseRuleDigestClient(md) {
    const bullets = [];
    for (const raw of String(md || "").split("\n")) {
      const m = raw.match(/^\s*[-*]\s+(.+)$/);
      if (m) bullets.push(m[1].trim());
    }
    if (!bullets.length) return [];
    return [{ topic: "全局规则要点", items: bullets }];
  }

  async function loadByoGitHubBoard(repoName, token) {
    const base = `https://api.github.com/repos/${repoName}`;
    const [mainCommitRaw, skillsDirRaw, rulesFileRaw, devicesDirRaw] = await Promise.all([
      ghBrowserJson(`${base}/commits/main`, token),
      ghBrowserJson(`${base}/contents/skills?ref=main`, token).catch(() => []),
      ghBrowserJson(`${base}/contents/rules/AGENTS.global.md?ref=main`, token).catch(() => null),
      ghBrowserJson(`${base}/contents/devices?ref=sync-ledger`, token).catch(() => []),
    ]);

    const mainRulesMd = rulesFileRaw?.content ? decodeB64Utf8(rulesFileRaw.content) : "";
    const mainCommitAt = mainCommitRaw?.commit?.committer?.date || null;

    const deviceEntries = Array.isArray(devicesDirRaw)
      ? devicesDirRaw.filter((e) => e && e.type === "file" && e.name.endsWith(".json"))
      : [];

    const ledgerDevices = (
      await Promise.all(
        deviceEntries.map(async (entry) => {
          const fileObj = await ghBrowserJson(
            `${base}/contents/devices/${encodeURIComponent(entry.name)}?ref=sync-ledger`,
            token
          ).catch(() => null);
          if (!fileObj?.content) return null;
          try {
            return JSON.parse(decodeB64Utf8(fileObj.content));
          } catch {
            return null;
          }
        })
      )
    ).filter(Boolean);

    const skillEntries = Array.isArray(skillsDirRaw)
      ? skillsDirRaw.filter((e) => e && e.type === "dir" && !e.name.startsWith("."))
      : [];

    const details = {};
    const originSkills = new Map();
    await Promise.all(
      skillEntries.map(async (entry) => {
        const mdRaw = await ghBrowserJson(
          `${base}/contents/skills/${encodeURIComponent(entry.name)}/SKILL.md?ref=main`,
          token
        ).catch(() => null);
        const md = mdRaw?.content ? decodeB64Utf8(mdRaw.content) : "";
        originSkills.set(entry.name, { name: entry.name, md, at: mainCommitAt });
        details[`skill:${entry.name}`] = {
          title: entry.name,
          subtitle: `${repoName}（GitHub 私有库）`,
          updated_at: mainCommitAt,
          markdown: md || "暂无详细内容",
          files: ["SKILL.md"],
          file_count: 1,
        };
      })
    );

    if (mainRulesMd) {
      details["rule:global-rules"] = {
        title: "全局协作规则",
        subtitle: `${repoName} · rules/AGENTS.global.md`,
        updated_at: mainCommitAt,
        markdown: mainRulesMd,
        files: ["rules/AGENTS.global.md"],
        file_count: 1,
      };
    }

    const devices = ledgerDevices.length
      ? ledgerDevices
      : [
          {
            device: { id: "remote-repo", display_name: repoName, short_label: repoName, platform: "GitHub" },
            clients: [{ id: "claude_code", name: "Claude Code", installed: true, rules_status: "synced" }],
            rules: { canonical_source: { sha256_short: "remote", mtime: mainCommitAt, in_git_repo: true }, digest: parseRuleDigestClient(mainRulesMd) },
            skills: [],
            automations: [],
          },
        ];

    const names = new Set([...originSkills.keys()]);
    for (const d of devices) {
      for (const s of d.skills || []) names.add(s.name);
      for (const a of d.automations || []) {
        details[`task:${a.id}`] = {
          title: a.short_name || a.name || a.id,
          subtitle: `${a.agent_label || a.agent} · ${a.schedule_human || "周期任务"}`,
          updated_at: a.last_run_at || null,
          markdown: `### 任务概览\n\n${a.short_desc || "自动运行任务"}\n\n- 状态：${a.status === "ACTIVE" ? "运行中" : "已暂停"}\n- 周期：${a.schedule_human || "—"}`,
          files: [],
          file_count: 0,
        };
      }
    }

    const unifiedSkills = [...names].sort().map((name) => {
      const oref = originSkills.get(name);
      const byDevice = {};
      let desc = "";
      let cat = "workflow";
      let catLabel = "工作流与效率";
      for (const d of devices) {
        const ds = (d.skills || []).find((s) => s.name === name);
        if (ds) {
          if (!desc) desc = ds.description || "";
          if (ds.category) cat = ds.category;
          if (ds.category_label) catLabel = ds.category_label;
          byDevice[d.device.id] = {
            installed: true,
            content_sha_short: ds.content_sha_short,
            mtime: ds.mtime,
            github_synced: Boolean(ds.github_synced),
            mounts: ds.mounts || {},
          };
        }
      }
      const latestDev = Object.values(byDevice).sort((a, b) => isoMs(b.mtime) - isoMs(a.mtime))[0];
      return {
        name,
        description: desc || "共享技能",
        category: cat,
        category_label: catLabel,
        scope: "shared",
        github_synced: Boolean(oref),
        github_at: oref?.at || null,
        canonical_sha_short: latestDev?.content_sha_short || null,
        canonical_at: latestDev?.mtime || oref?.at || null,
        by_device: byDevice,
      };
    });

    ui.byoDetails = details;
    ui.byoRepo = repoName;
    ui.byoUnlockedToken = token;

    return {
      generated_at: new Date().toISOString(),
      runtime_mode: "byo_github",
      data_source: "byo_github_direct",
      cross_device_enabled: true,
      github_enabled: true,
      repo: { name: repoName },
      local_device: devices[0],
      devices,
      cross_device_diff: {
        rules_baseline: {
          canonical_sha_short: devices[0]?.rules?.canonical_source?.sha256_short || null,
          canonical_at: mainCommitAt || devices[0]?.rules?.canonical_source?.mtime || null,
          in_origin_main: Boolean(mainRulesMd),
        },
        unified_skills: unifiedSkills,
      },
      prompts: buildDefaultPrompts(repoName),
    };
  }

  function buildDefaultPrompts(repoName = null) {
    const origin = getPublicBoardOrigin();
    const repoPlaceholder = repoName || "<你的GitHub用户名>/agent-sync-data";
    return {
      install_single: [
        "请帮我安装或覆盖升级 Agent Sync 本机看板（免费使用，纯本地运行，本机脚本透明可读，新用户不需要 GitHub 也不需要设密码）：",
        "",
        `1. 运行官方一键安装 / 升级命令：\`curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}\``,
        "   - 若本机已安装过旧版，会自动停止旧服务、清理旧版脚本与前端缓存并覆盖升级到最新版，同时完整保留原有跨电脑 GitHub 仓库绑定、设备标识与仅本机规则（原本已连远程电脑的重装后自动保持跨端连接）；",
        "   - 仅使用系统自带 Python 3，安装开机自启服务（仅监听 127.0.0.1:4392），不上传任何提示词正文或密钥；",
        "   - 自动发现本机已安装的 AI 工具（Claude Code、Cursor、Codex、Antigravity、WorkBuddy、OpenClaw、Hermes、OpenCode、Windsurf），自动保护含内网地址、凭据或内部依赖的技能为「仅本机保留」，不修改任何现有文件。",
        "2. 完成后用浏览器打开 `http://127.0.0.1:4392`，简短告诉我是否完成旧版覆盖升级、当前模式（单机 / 跨电脑）、已连接的远程电脑，以及检测到的 AI 工具和技能数量。",
      ].join("\n"),
      enable_cross_device: [
        "请帮我为 Agent Sync 开启跨电脑 GitHub 同步（仅用我自己账号下的私有仓库，无需部署 Vercel）：",
        "",
        "1. 检查 `gh auth status`；若未登录，引导我在浏览器点一次完成 `gh auth login`。",
        "2. 在我自己的 GitHub 账号下创建一个私有仓库（如 `agent-sync-data`，已有则复用），并执行：",
        "   `python3 ~/.agent-sync/bin/agent_sync_helper.py --bind-github <我的GitHub用户名>/agent-sync-data`",
        "3. 绑定完成后刷新 `http://127.0.0.1:4392`，并告诉我第 2 台电脑绑定用的仓库名。",
      ].join("\n"),
      join_second_device: [
        `请把这台电脑接入我的 Agent Sync 跨电脑同步看板（私有仓库 \`${repoPlaceholder}\`）：`,
        "",
        `1. 若本机未安装，先运行：\`curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}\``,
        `2. 确认 \`gh auth status\` 已登录后，执行绑定：\`python3 ~/.agent-sync/bin/agent_sync_helper.py --bind-github ${repoPlaceholder}\``,
        "3. 完成后打开 `http://127.0.0.1:4392`（不自动覆盖本机已有文件），告诉我这台电脑的检测结果。",
      ].join("\n"),
      uninstall_command: "python3 ~/.agent-sync/bin/uninstall_helper.py",
    };
  }

  // -------------------------------------------------------------------------
  // Local Helper Probing & Sync
  // -------------------------------------------------------------------------

  async function probeHelperEndpoint(baseUrl, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl}/health`, {
        method: "GET",
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const info = await res.json();
      if (!info || !info.ok || info.service !== "agent-sync-helper" || !info.device_id) return null;
      return info;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function probeLocalHelper() {
    if (params.get("demo") === "1") {
      ui.helperConnected = false;
      ui.helperSameOrigin = false;
      return null;
    }
    let info = null;
    let sameOrigin = false;
    if (isLocalHostOrigin) {
      info = await probeHelperEndpoint(window.location.origin, 1500);
      if (info) {
        HELPER_BASE = window.location.origin;
        sameOrigin = true;
      }
    }
    if (!info) {
      HELPER_BASE = DEFAULT_HELPER_BASE;
      info = await probeHelperEndpoint(HELPER_BASE, 750);
    }
    if (!info) {
      ui.helperConnected = false;
      ui.helperSameOrigin = false;
      return null;
    }
    const wasConnected = ui.helperConnected;
    ui.helperConnected = true;
    ui.helperSameOrigin = sameOrigin;
    ui.helperToken = info.token || ui.helperToken;
    ui.helperVersion = info.helper_version || null;
    ui.helperMode = info.mode || "local";
    ui.helperDeviceId = info.device_id;
    ui.helperDisplayName = info.display_name || info.device_id;
    ui.helperBoardOrigin = info.board_origin || DEFAULT_BOARD_ORIGIN;
    ui.helperCapabilities = Array.isArray(info.capabilities) ? info.capabilities : ["align_local", "scope_toggle"];
    ui.pinnedDeviceId = info.device_id;
    writeStorage(LS_DEVICE_KEY, info.device_id);
    if (!wasConnected) {
      trackEvent("helper_connected", { mode: ui.helperMode, os: ENV_INFO.os });
    }
    return info;
  }

  async function triggerLocalHelperLedgerSync({ force = false } = {}) {
    if (!ui.helperConnected || ui.helperMode !== "github" || !ui.helperToken) return { ok: false };
    const now = Date.now();
    if (!force && ui.lastHelperSyncAt && now - ui.lastHelperSyncAt < HELPER_COOLDOWN_MS) return { skipped: true };
    if (ui.helperSyncing) return { skipped: true };
    ui.helperSyncing = true;
    ui.lastHelperSyncAt = now;
    updateTopActions();
    try {
      const res = await fetch(`${HELPER_BASE}/sync`, {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Sync-Trigger": "web-board",
          "X-Agent-Sync-Token": ui.helperToken,
        },
        body: JSON.stringify({ force }),
      });
      return await res.json().catch(() => ({ ok: false }));
    } catch {
      return { ok: false };
    } finally {
      ui.helperSyncing = false;
      updateTopActions();
    }
  }

  // -------------------------------------------------------------------------
  // Main Data Loader (Local Helper -> BYO-GitHub -> Public Demo / Optional Passcode)
  // -------------------------------------------------------------------------

  async function load({ silent = false, skipHelperSync = false } = {}) {
    if (ui.loadingInFlight) return;
    ui.loadingInFlight = true;
    try {
      const helperInfo = await probeLocalHelper();

      // 1. Local Helper connected -> real local/cross-device board!
      if (helperInfo) {
        const res = await fetch(`${HELPER_BASE}/board?refresh=1`, { cache: "no-store" });
        if (!res.ok) throw new Error(`本机助手返回 HTTP ${res.status}`);
        const board = await res.json();
        ui.state = board;
        ui.viewMode = board.cross_device_enabled || board.github_enabled ? "local_multi" : "local_single";
        ui.lastLoadedAt = Date.now();
        elFooter.hidden = false;
        render();
        if (!skipHelperSync && board.github_enabled) {
          triggerLocalHelperLedgerSync().then((sr) => {
            if (sr && (sr.pushed || sr.changed)) load({ silent: true, skipHelperSync: true });
          });
        }
        return;
      }

      // 2. Browser BYO-GitHub Remote View (if user configured on this browser)
      const byo = readByoConfig();
      if (byo && params.get("demo") !== "1") {
        if (byo.encrypted && !ui.byoUnlockedToken) {
          renderByoUnlockGate(byo);
          return;
        }
        const token = ui.byoUnlockedToken || byo.token;
        if (token) {
          const board = await loadByoGitHubBoard(byo.repo, token);
          ui.state = board;
          ui.viewMode = "byo_github";
          ui.lastLoadedAt = Date.now();
          elFooter.hidden = false;
          render();
          return;
        }
      }

      // 3. Public Demo Landing Page (or optional private Vercel instance with BOARD_PASSCODE)
      const qs = new URLSearchParams({ refresh: "1" });
      if (params.get("demo") === "1") qs.set("demo", "1");
      const res = await fetch(`/api/state?${qs.toString()}`, { cache: "no-store" });
      if (res.status === 401) {
        ui.state = null;
        renderPasscodeGate();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      ui.state = data;
      ui.viewMode = data.is_demo ? "demo" : "cloud";
      ui.lastLoadedAt = Date.now();
      elFooter.hidden = false;
      render();
    } catch (err) {
      if (!silent || !ui.state) {
        elApp.innerHTML = `<div class="wrap"><div class="loading">读取失败：${esc(err.message)}</div></div>`;
      }
    } finally {
      ui.loadingInFlight = false;
    }
  }

  function scheduleAutoRefresh(reason) {
    if (!ui.state || ui.viewMode === "demo") return;
    const now = Date.now();
    if (reason === "tab" && now - ui.lastLoadedAt < TAB_STALE_MS) return;
    if (now - ui.lastAutoTriggerAt < AUTO_REFRESH_DEBOUNCE_MS) return;
    ui.lastAutoTriggerAt = now;
    load({ silent: true, skipHelperSync: false });
  }

  // -------------------------------------------------------------------------
  // Optional Gates (Local BYO PIN Unlock & Legacy Self-Host Passcode)
  // -------------------------------------------------------------------------

  function renderByoUnlockGate(byo) {
    document.body.classList.remove("mode-landing");
    document.body.classList.add("mode-app");
    if (elBtnRemoteView) elBtnRemoteView.hidden = true;
    elBtnOnboard.hidden = true;
    elBtnCrossDevice.hidden = true;
    elBtnHelperStatus.hidden = true;
    elBtnLogout.hidden = true;
    elNavStrip.hidden = true;
    elFooter.hidden = false;
    elApp.innerHTML = `<div class="wrap">
      <section class="auth-gate" aria-label="本机口令解锁">
        <h1 class="auth-title">解锁远程看板</h1>
        <p class="auth-sub">你为仓库 <code>${esc(byo.repo)}</code> 设置了本机加密口令；口令仅在当前浏览器解密，绝不发往服务器。</p>
        <form id="byo-unlock-form" class="auth-form">
          <input id="byo-pin" class="auth-input" type="password" placeholder="输入本机解锁口令" required autofocus>
          <button id="byo-unlock-btn" class="btn-navy auth-submit" type="submit">解锁查看</button>
          <button id="byo-clear-btn" class="btn-ghost" type="button">改回示例视图并清除本地保存</button>
          <p id="byo-err" class="auth-err" role="alert"></p>
        </form>
      </section>
    </div>`;
    document.getElementById("byo-clear-btn")?.addEventListener("click", () => {
      writeStorage(LS_BYO_KEY, null);
      ui.byoUnlockedToken = null;
      load();
    });
    document.getElementById("byo-unlock-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const pin = document.getElementById("byo-pin")?.value || "";
      const errEl = document.getElementById("byo-err");
      try {
        const token = await decryptSecretWithPin(byo.encrypted, pin);
        ui.byoUnlockedToken = token;
        await load();
      } catch {
        errEl.textContent = "口令不正确，无法解密本地保存的 Token";
      }
    });
  }

  function renderPasscodeGate(errorMsg = "") {
    document.body.classList.remove("mode-landing");
    document.body.classList.add("mode-app");
    if (elBtnRemoteView) elBtnRemoteView.hidden = true;
    elBtnOnboard.hidden = true;
    elBtnCrossDevice.hidden = true;
    elBtnHelperStatus.hidden = true;
    elBtnLogout.hidden = true;
    elNavStrip.hidden = true;
    elFooter.hidden = true;
    elApp.innerHTML = `<div class="wrap">
      <section class="auth-gate" aria-label="访问验证">
        <h1 class="auth-title">输入访问口令</h1>
        <p class="auth-sub">该私有实例已开启口令保护；验证后当前浏览器记住 30 天。</p>
        <form id="auth-form" class="auth-form">
          <input id="auth-passcode" class="auth-input" type="password" placeholder="请输入访问口令" required autofocus>
          <button id="auth-submit" class="btn-navy auth-submit" type="submit">进入看板</button>
          <p id="auth-err" class="auth-err" role="alert">${esc(errorMsg)}</p>
        </form>
      </section>
    </div>`;
    document.getElementById("auth-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const passcode = document.getElementById("auth-passcode")?.value || "";
      const errEl = document.getElementById("auth-err");
      const btn = document.getElementById("auth-submit");
      btn.disabled = true;
      try {
        const res = await fetch("/api/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ passcode }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok || !out.ok) {
          errEl.textContent = out.error || "口令不正确";
          btn.disabled = false;
          return;
        }
        await load();
      } catch (err) {
        errEl.textContent = `验证失败：${err.message}`;
        btn.disabled = false;
      }
    });
  }

  // -------------------------------------------------------------------------
  // Header, Footer & Navigation
  // -------------------------------------------------------------------------

  function updateTopActions() {
    const data = ui.state;
    if (!data) return;

    const isLanding = ui.viewMode === "demo";
    document.body.classList.toggle("mode-landing", isLanding);
    document.body.classList.toggle("mode-app", !isLanding);
    if (elNavStrip) elNavStrip.hidden = isLanding;

    if (elBrandBadge) {
      if (isLanding) {
        elBrandBadge.hidden = true;
      } else if (ui.viewMode === "local_single") {
        elBrandBadge.hidden = false;
        elBrandBadge.textContent = "单机模式";
      } else if (ui.viewMode === "byo_github") {
        elBrandBadge.hidden = false;
        elBrandBadge.textContent = "远程只读";
      } else {
        elBrandBadge.hidden = true;
      }
    }

    if (isLanding) {
      if (elBtnRemoteView) elBtnRemoteView.hidden = false;
      elBtnOnboard.hidden = true;
      elBtnCrossDevice.hidden = true;
      elBtnHelperStatus.hidden = true;
    } else if (ui.helperConnected) {
      if (elBtnRemoteView) elBtnRemoteView.hidden = true;
      elBtnOnboard.hidden = true;
      elBtnHelperStatus.hidden = false;
      elBtnHelperStatus.classList.toggle("is-busy", ui.helperSyncing);
      const label = ui.viewMode === "local_single" ? "本机已连接" : ui.helperDisplayName || "本机";
      elBtnHelperStatus.innerHTML = ui.helperSyncing
        ? `<span class="status-dot"></span><span>同步中 · ${esc(label)}</span>`
        : `<span class="status-dot"></span><span>${esc(label)}</span>`;
      elBtnCrossDevice.hidden = false;
      elBtnCrossDevice.textContent = ui.viewMode === "local_single" ? "+ 开启跨电脑同步" : "+ 接入新电脑";
    } else if (ui.viewMode === "byo_github") {
      if (elBtnRemoteView) elBtnRemoteView.hidden = true;
      elBtnOnboard.hidden = false;
      elBtnOnboard.textContent = "接入本机";
      elBtnCrossDevice.hidden = true;
      elBtnHelperStatus.hidden = true;
    } else {
      if (elBtnRemoteView) elBtnRemoteView.hidden = true;
      elBtnOnboard.hidden = false;
      elBtnOnboard.textContent = "接入本机";
      elBtnCrossDevice.hidden = true;
      elBtnHelperStatus.hidden = true;
    }

    if (elBtnLogout) {
      if (ui.viewMode === "byo_github") {
        elBtnLogout.hidden = false;
        elBtnLogout.textContent = "退出远程";
      } else if (data.auth_enabled) {
        elBtnLogout.hidden = false;
        elBtnLogout.textContent = "锁定页面";
      } else {
        elBtnLogout.hidden = true;
      }
    }

    if (elFooterSource) {
      const sourceTextMap = {
        demo: "Agent Sync · 免费使用 · 本机脚本全透明可读 · 支持一键卸载",
        local_single: `来源：本机实时扫描（纯本地，无需 GitHub · ${fmtDate(data.generated_at)}）`,
        local_multi: `来源：本机 + 你的私有库 ${data.repo?.name || ""}（${fmtDate(data.generated_at)}）`,
        byo_github: `来源：浏览器直连你的私有库 ${ui.byoRepo || ""}（零中转 · ${fmtDate(data.generated_at)}）`,
        cloud: `来源：私有云端同步（${fmtDate(data.generated_at)}）`,
      };
      elFooterSource.textContent = sourceTextMap[ui.viewMode] || "Agent Sync";
    }
  }

  function renderLandingPage(data, innerExhibitHtml) {
    const origin = getPublicBoardOrigin();
    const cmdLine = `curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}`;
    const allUnified = data.cross_device_diff?.unified_skills || [];
    const single = isSingleMachineView(data);
    const devices = single ? [data.local_device] : data.devices?.length ? data.devices : [data.local_device];
    const totalActiveTasks = devices.reduce(
      (sum, d) => sum + (d.automations || []).filter((a) => a.status === "ACTIVE" && !a.one_time).length,
      0
    );
    const safariNotice =
      ENV_INFO.isSafari && window.location.protocol === "https:"
        ? `<div class="safari-tip" style="max-width:740px;margin:0 auto 16px;">检测到你正在使用 Safari：Safari 会拦截公网网页连本机端口。安装完成后直接打开 <a href="http://127.0.0.1:${HELPER_PORT}" target="_blank" rel="noopener">http://127.0.0.1:${HELPER_PORT}</a> 即可离线使用，或用 Chrome 打开本页。</div>`
        : "";

    const agents = [
      "Claude Code",
      "Cursor",
      "Codex",
      "Antigravity",
      "WorkBuddy",
      "OpenClaw",
      "Hermes",
      "OpenCode",
      "Windsurf",
    ];

    return `
      <section class="landing-hero-wrap">
        <div class="wrap">
          <div class="landing-hero">
            <div class="hero-eyebrow">
              <span class="hero-pulse"></span>
              <span>免费使用 · macOS · 纯本地运行 · 零密码免 GitHub</span>
            </div>
            <h1 class="hero-title">
              <span class="hero-line">多款 AI 工具的 Skills 与规则，</span><br>
              <span class="hero-title-accent">一眼对齐。</span>
            </h1>
            <p class="hero-sub">
              同时用着 Claude Code、Cursor、Codex、Antigravity？告别反复复制与版本黑盒。发一句 Prompt，30 秒在本地跑起统一同步看板，公司内部敏感技能自动本机隔离。
            </p>
            <div class="hero-cta-row">
              <button id="btn-hero-copy-prompt" class="btn-hero-primary" type="button">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5" stroke="currentColor" stroke-width="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2H3.5A1.5 1.5 0 0 0 2 3.5V9.5A1.5 1.5 0 0 0 3.5 11H5" stroke="currentColor" stroke-width="1.5"/></svg>
                <span>复制安装 Prompt（30 秒接入）</span>
              </button>
              <button class="btn-hero-secondary" type="button" data-open-onboard="1">查看完整 Prompt 与卸载说明</button>
            </div>
            <div class="hero-cmd-pill">
              <span class="hero-cmd-text">$ ${esc(cmdLine)}</span>
              <button id="btn-hero-copy-cmd" class="hero-cmd-copy" type="button">复制命令</button>
            </div>
            <div class="hero-agents-strip">
              ${agents.map((a) => `<span class="agent-chip">${esc(a)}</span>`).join("")}
              <span class="agent-chip is-note">+ Orca 自动兼容</span>
            </div>
          </div>
        </div>
      </section>

      <section class="demo-stage">
        <div class="wrap">
          ${safariNotice}
          <div class="demo-stage-caption">
            <span>下方为交互式示例预览（非你本机真实数据）· 可点击任意行查看详情或切换视图</span>
          </div>
          <div class="demo-window">
            <div class="demo-win-bar">
              <div class="demo-win-left">
                <span class="win-dots" aria-hidden="true">
                  <span class="win-dot r"></span>
                  <span class="win-dot y"></span>
                  <span class="win-dot g"></span>
                </span>
                <span class="demo-win-url">示例预览 · http://127.0.0.1:${HELPER_PORT}</span>
              </div>
              <div class="demo-win-tabs" role="tablist" aria-label="示例看板标签">
                <button class="demo-win-tab ${ui.activeTab === "skills" ? "active" : ""}" type="button" data-demo-tab="skills">Skills ${allUnified.length}</button>
                <button class="demo-win-tab ${ui.activeTab === "rules" ? "active" : ""}" type="button" data-demo-tab="rules">全局规则</button>
                <button class="demo-win-tab ${ui.activeTab === "tasks" ? "active" : ""}" type="button" data-demo-tab="tasks">定时任务 ${totalActiveTasks}</button>
              </div>
              <div class="demo-mode-switch" role="group" aria-label="切换示例视图">
                <button class="demo-mode-btn ${ui.demoLayout === "single" ? "active" : ""}" type="button" data-demo-layout="single">单机视图</button>
                <button class="demo-mode-btn ${ui.demoLayout === "multi" ? "active" : ""}" type="button" data-demo-layout="multi">多电脑视图</button>
              </div>
            </div>
            <div class="demo-win-body">
              ${innerExhibitHtml}
            </div>
          </div>

          <div class="landing-pillars">
            <div class="pillar-card">
              <div class="pillar-num">01 · 零门槛单机起飞</div>
              <h3 class="pillar-title">不设密码、不依赖 GitHub</h3>
              <p class="pillar-desc">仅用 macOS 自带 Python 3，安装完自动打开本地看板，离线秒开；接入本机后自动切为极简工作台视图，点击红叉先备份再对齐。</p>
            </div>
            <div class="pillar-card">
              <div class="pillar-num">02 · 敏感技能自动保护</div>
              <h3 class="pillar-title">公司内部技能绝不误传</h3>
              <p class="pillar-desc">自动识别含企业内网域名、私有 IP、密钥凭据或内部声明的技能并标记为「仅本机保留」，支持同电脑工具间对齐，严禁上传云端。</p>
            </div>
            <div class="pillar-card">
              <div class="pillar-num">03 · 渐进式跨电脑同步</div>
              <h3 class="pillar-title">双机党按需绑定私有库</h3>
              <p class="pillar-desc">有家里与公司同步需求时，在单机看板一键绑定你自己的 GitHub 私有库即可双向对齐，数据全程直连，不经第三方服务器中转。</p>
            </div>
          </div>
        </div>
      </section>
    `;
  }

  function getActiveTaskDevice(data) {
    const devices = data?.devices?.length ? data.devices : data?.local_device ? [data.local_device] : [];
    if (!devices.length) return null;
    if (isSingleMachineView(data)) return devices[0];
    if (ui.activeTaskDeviceId) {
      const exact = devices.find((d) => d.device?.id === ui.activeTaskDeviceId);
      if (exact) return exact;
    }
    const curId = getCurrentDeviceId(data);
    if (!ui.userPickedTaskDevice && curId) {
      const curDev = devices.find((d) => d.device?.id === curId);
      if (curDev) return curDev;
    }
    return devices[0];
  }

  function renderNav(data) {
    const single = isSingleMachineView(data);
    const devices = single ? [data.local_device] : data.devices?.length ? data.devices : [data.local_device];
    const totalActiveTasks = devices.reduce(
      (sum, d) => sum + (d.automations || []).filter((a) => a.status === "ACTIVE" && !a.one_time).length,
      0
    );
    const activeTaskDev = getActiveTaskDevice(data);
    const devAutos = activeTaskDev?.automations || [];
    const devActiveTasks = devAutos.filter((a) => a.status === "ACTIVE" && !a.one_time).length;
    const devAllTasks = devAutos.length;
    const allUnified = data.cross_device_diff?.unified_skills || data.local_device?.skills || [];

    const tabs = [
      { id: "skills", label: "Skills", count: allUnified.length },
      { id: "rules", label: "全局规则", count: null },
      { id: "tasks", label: "定时任务", count: totalActiveTasks },
    ];

    elNavTabs.innerHTML = tabs
      .map(
        (t) => `
        <button class="nav-tab" role="tab" type="button" data-tab="${t.id}" aria-selected="${ui.activeTab === t.id ? "true" : "false"}">
          ${esc(t.label)}${t.count !== null ? `<span class="nav-count">${t.count}</span>` : ""}
        </button>`
      )
      .join("");

    if (ui.activeTab === "skills") {
      elNavExtra.innerHTML = `
        <button class="scope-btn ${ui.skillSort === "category" ? "active" : ""}" type="button" data-skill-sort="category">按类型</button>
        <button class="scope-btn ${ui.skillSort === "latest" ? "active" : ""}" type="button" data-skill-sort="latest">按最新</button>
      `;
    } else if (ui.activeTab === "tasks") {
      elNavExtra.innerHTML = `
        <button class="scope-btn ${!ui.showAllTasks ? "active" : ""}" type="button" data-scope="active">运行中 (${devActiveTasks})</button>
        <button class="scope-btn ${ui.showAllTasks ? "active" : ""}" type="button" data-scope="all">全部 (${devAllTasks})</button>
      `;
    } else {
      elNavExtra.innerHTML = "";
    }

    elNavTabs.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ui.activeTab = btn.getAttribute("data-tab");
        render();
        scheduleAutoRefresh("tab");
      });
    });
    elNavExtra.querySelectorAll("[data-skill-sort]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ui.skillSort = btn.getAttribute("data-skill-sort");
        render();
      });
    });
    elNavExtra.querySelectorAll("[data-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ui.showAllTasks = btn.getAttribute("data-scope") === "all";
        render();
      });
    });
  }

  // -------------------------------------------------------------------------
  // Table Headers & Legends (Adaptive: Flat Single-Machine vs. Two-Tier Multi-Device)
  // -------------------------------------------------------------------------

  function buildDeviceGroups(data) {
    const local = data.local_device;
    const single = isSingleMachineView(data);
    const localApps = getDeviceApps(local, ["claude_code", "cursor", "codex"]);
    const currentId = getCurrentDeviceId(data);

    if (single) {
      return [
        {
          id: local.device.id,
          label: local.device.short_label || local.device.display_name || "本机",
          connected: true,
          isLocal: true,
          isCurrent: true,
          device: local,
          apps: localApps,
        },
      ];
    }

    const devices = data.devices?.length ? data.devices : [local];
    return devices.map((dev, idx) => ({
      id: dev.device.id,
      label: dev.device.short_label || dev.device.display_name || `电脑 ${idx + 1}`,
      connected: true,
      isLocal: idx === 0,
      isCurrent: Boolean(currentId && dev.device.id === currentId),
      device: dev,
      apps: getDeviceApps(dev, ["claude_code", "cursor"]),
    }));
  }

  function currentColClasses(g, aIdx, single) {
    if (single || !g.isCurrent) return "";
    const cls = ["is-current-col"];
    if (aIdx === 0) cls.push("is-current-start");
    if (aIdx === g.apps.length - 1) cls.push("is-current-end");
    return cls.join(" ");
  }

  function renderAdaptiveHeaders(itemLabel, secondLabel, groups, single) {
    if (single) {
      const g = groups[0];
      const appHeaders = g.apps.map((aid) => `<th>${esc(getClientName(g.device, aid))}</th>`).join("");
      return `
        <thead>
          <tr class="tier-single">
            <th class="th-left">${esc(itemLabel)}</th>
            <th>${esc(secondLabel)}</th>
            ${appHeaders}
          </tr>
        </thead>
      `;
    }

    const tier1Groups = groups
      .map((g, idx) => {
        const curCls = g.isCurrent ? "is-current-col is-current-start is-current-end" : "";
        const tag = g.isCurrent ? '<span class="this-device-tag">本机</span>' : "";
        return `
        <th class="th-group ${idx > 0 ? "group-sep" : ""} ${curCls}" colspan="${g.apps.length}">
          <span class="spanner">${esc(g.label)}${tag}</span>
        </th>`;
      })
      .join("");

    const tier2Apps = groups
      .map((g, gIdx) =>
        g.apps
          .map(
            (aid, aIdx) =>
              `<th class="${gIdx > 0 && aIdx === 0 ? "group-sep" : ""} ${currentColClasses(g, aIdx, false)}">${esc(
                getClientName(g.device, aid)
              )}</th>`
          )
          .join("")
      )
      .join("");

    return `
      <thead>
        <tr class="tier-1">
          <th class="th-left" rowspan="2">${esc(itemLabel)}</th>
          <th class="th-standalone" rowspan="2">${esc(secondLabel)}</th>
          ${tier1Groups}
          <th class="th-group group-sep"><span class="spanner">GitHub</span></th>
        </tr>
        <tr class="tier-2">
          ${tier2Apps}
          <th class="group-sep">私有库</th>
        </tr>
      </thead>
    `;
  }

  function legendHtml(single) {
    const errText =
      ui.viewMode === "demo"
        ? "未安装或旧版本（接入本机后点击红叉即可一键对齐）"
        : single
        ? "未安装或旧版本（点击红叉可本机一键对齐，写入前自动备份）"
        : "未同步或旧版本（点击本机或未上传红叉可手动同步）";
    return `
      <div class="legend">
        <span class="legend-item"><span class="mark mark-ok">${SVG_CHECK}</span>已对齐最新</span>
        <span class="legend-item"><span class="mark mark-err">${SVG_CROSS}</span>${errText}</span>
        <span class="legend-item"><span class="mark-dash">—</span>仅本机保护或无需同步</span>
      </div>
    `;
  }

  // -------------------------------------------------------------------------
  // Exhibit 1: Skills Matrix
  // -------------------------------------------------------------------------

  function isDeviceSkillAligned(devSkill, baseline) {
    if (!devSkill) return false;
    if (baseline.sha && devSkill.content_sha_short) {
      return devSkill.content_sha_short === baseline.sha;
    }
    if (baseline.at && devSkill.mtime) {
      return isoMs(devSkill.mtime) >= isoMs(baseline.at);
    }
    return true;
  }

  function renderSkillsExhibit(data) {
    const single = isSingleMachineView(data);
    const groups = buildDeviceGroups(data);
    const unified = data.cross_device_diff?.unified_skills || [];

    const enriched = unified.map((u) => {
      const localOnly = isLocalOnlySkill(u);
      const devMap = u.by_device || {};
      const localDevSkill = u.local || devMap[groups[0].id] || null;
      const baseline = single
        ? {
            sha: localDevSkill?.content_sha_short || u.canonical_sha_short || null,
            at: localDevSkill?.mtime || u.canonical_at || null,
          }
        : {
            sha: u.canonical_sha_short || u.origin_sha_short || localDevSkill?.content_sha_short || null,
            at: u.canonical_at || pickLatestIso([u.origin_at, ...Object.values(devMap).map((d) => d?.mtime)]),
          };

      let allAligned = true;
      for (const g of groups) {
        const ds = g.isLocal ? localDevSkill : devMap[g.id];
        if (localOnly && !g.isLocal) continue;
        if (!ds || ds.installed === false || (!single && !localOnly && !isDeviceSkillAligned(ds, baseline))) {
          allAligned = false;
          break;
        }
        const mounts = ds.mounts || {};
        for (const aid of g.apps) {
          const m = mounts[aid];
          if (m !== "symlink_ok" && m !== "synced_copy" && m !== "config_dir_mount" && m !== "local_only_ok") {
            allAligned = false;
            break;
          }
        }
      }
      if (!single && !localOnly && !u.github_synced) allAligned = false;

      const catKey = localOnly ? "local_only" : u.category || "workflow";
      const catLabel = localOnly ? "仅本机保留" : u.category_label || "工作流与效率";
      return { u, localOnly, baseline, latestAt: baseline.at || "", allAligned, catKey, catLabel };
    });

    const visibleItems = single
      ? enriched.filter((e) => Boolean(e.u.local || (e.u.by_device || {})[groups[0].id]))
      : enriched;
    const localOnlyCount = visibleItems.filter((e) => e.localOnly).length;
    const alignedCount = visibleItems.filter((e) => e.allAligned).length;
    const unsyncedGhCount = visibleItems.filter((e) => !e.localOnly && !e.u.github_synced).length;

    let headline;
    if (!visibleItems.length) {
      headline = "暂未扫描到已安装的自定义 Skills";
    } else if (single) {
      const gap = visibleItems.length - alignedCount;
      headline =
        gap === 0
          ? `本机 ${visibleItems.length} 项 Skills 已在 ${groups[0].apps.length} 款 AI 工具全部对齐`
          : `本机共 ${visibleItems.length} 项 Skills，其中 ${gap} 项待对齐到其他 AI 工具`;
    } else if (unsyncedGhCount > 0) {
      headline = `共 ${visibleItems.length - localOnlyCount} 项共享 Skills，其中 ${unsyncedGhCount} 项尚未上传至 GitHub`;
    } else {
      headline = `共 ${visibleItems.length - localOnlyCount} 项共享 Skills 已同步至 GitHub${localOnlyCount ? `（另 ${localOnlyCount} 项仅本机保留）` : ""}`;
    }

    const catOrder = { visual: 0, writing: 1, engineering: 2, workflow: 3, local_only: 9 };
    if (ui.skillSort === "latest") {
      visibleItems.sort((a, b) => isoMs(b.latestAt) - isoMs(a.latestAt) || a.u.name.localeCompare(b.u.name));
    } else {
      visibleItems.sort(
        (a, b) =>
          (catOrder[a.catKey] ?? 5) - (catOrder[b.catKey] ?? 5) ||
          isoMs(b.latestAt) - isoMs(a.latestAt) ||
          a.u.name.localeCompare(b.u.name)
      );
    }

    const rowParts = [];
    const currentGroup = groups.find((g) => g.isCurrent) || groups[0];
    let currentHasPushable = false;
    let lastCat = null;
    const totalCols = 2 + groups.reduce((acc, g) => acc + g.apps.length, 0) + (single ? 0 : 1);

    for (const { u, localOnly, baseline, latestAt, catLabel } of visibleItems) {
      if (ui.skillSort === "category" && catLabel !== lastCat) {
        lastCat = catLabel;
        if (single) {
          rowParts.push(`<tr class="cat-row"><td colspan="${totalCols}">${esc(catLabel)}</td></tr>`);
        } else {
          const pads = groups
            .map(
              (g, gIdx) =>
                `<td colspan="${g.apps.length}" class="${gIdx > 0 ? "group-sep" : ""} ${
                  g.isCurrent ? "is-current-col is-current-start is-current-end" : ""
                }"></td>`
            )
            .join("");
          rowParts.push(`<tr class="cat-row"><td colspan="2">${esc(catLabel)}</td>${pads}<td class="group-sep"></td></tr>`);
        }
      }

      const localSkill = u.local || (u.by_device || {})[groups[0].id] || null;
      const curDevSkill = currentGroup.isLocal ? localSkill : (u.by_device || {})[currentGroup.id];
      const currentHoldsLatest = Boolean(curDevSkill && isDeviceSkillAligned(curDevSkill, baseline));
      const canPushSkill = !single && !localOnly && !u.github_synced && canHelperAct("push") && currentHoldsLatest;
      if (canPushSkill) currentHasPushable = true;

      const groupCells = groups
        .map((g, gIdx) =>
          g.apps
            .map((aid, aIdx) => {
              const sepCls = !single && gIdx > 0 && aIdx === 0 ? "group-sep" : "";
              const curCls = currentColClasses(g, aIdx, single);
              const ds = g.isLocal ? localSkill : (u.by_device || {})[g.id];

              if (localOnly && !ds) {
                return `<td class="td-center ${sepCls} ${curCls}">${dashMark("仅本机保留")}</td>`;
              }

              const canAlignLocal = Boolean(g.isCurrent && canHelperAct("align_local"));
              const canPullRemote = Boolean(!single && !localOnly && g.isCurrent && u.github_synced && canHelperAct("pull"));

              if (!ds || ds.installed === false) {
                const act = canPullRemote ? "pull" : canAlignLocal ? "align_local" : null;
                const cell = act ? actionErrBtn("skill", u.name, "未装", act, aid) : errMark("未装");
                return `<td class="td-center ${sepCls} ${curCls}">${cell}</td>`;
              }

              const m = (ds.mounts || {})[aid];
              if (m === "not_installed") return `<td class="td-center ${sepCls} ${curCls}">${dashMark()}</td>`;

              if (m === "missing" || !m) {
                const act = canPullRemote && !isDeviceSkillAligned(ds, baseline) ? "pull" : canAlignLocal ? "align_local" : null;
                const cell = act ? actionErrBtn("skill", u.name, "未装", act, aid) : errMark("未装");
                return `<td class="td-center ${sepCls} ${curCls}">${cell}</td>`;
              }

              if (m === "outdated") {
                const verInfo = (ds.mount_versions || {})[aid];
                const oldLbl = fmtShortDay(verInfo?.mtime) || "旧版";
                const cell = canAlignLocal ? actionErrBtn("skill", u.name, oldLbl, "align_local", aid) : errMark(oldLbl);
                return `<td class="td-center ${sepCls} ${curCls}">${cell}</td>`;
              }

              if (!single && !localOnly && !isDeviceSkillAligned(ds, baseline)) {
                const oldLbl = fmtShortDay(ds.mtime) || "旧版";
                const cell = canPullRemote ? actionErrBtn("skill", u.name, oldLbl, "pull", aid) : errMark(oldLbl);
                return `<td class="td-center ${sepCls} ${curCls}">${cell}</td>`;
              }

              return `<td class="td-center ${sepCls} ${curCls}">${checkMark()}</td>`;
            })
            .join("")
        )
        .join("");

      const ghTd = single
        ? ""
        : `<td class="td-center group-sep">${
            localOnly
              ? dashMark(u.sensitivity?.reason_summary || "仅本机保留，不上传 GitHub")
              : u.github_synced
              ? checkMark()
              : canPushSkill
              ? actionErrBtn("skill", u.name, "未上传", "push")
              : errMark("未上传")
          }</td>`;

      const scopeTag = localOnly
        ? `<span class="scope-tag ${u.sensitivity?.auto_detected ? "is-auto" : ""}" title="${esc(
            u.sensitivity?.reason_summary || "仅本机保留，默认不上传 GitHub"
          )}">${u.sensitivity?.auto_detected ? "自动识别 · 仅本机" : "仅本机"}</span>`
        : "";

      const descLine = localOnly && u.sensitivity?.reason_summary
        ? `${u.description || "内部技能"} · ${u.sensitivity.reason_summary}`
        : u.description || "共享技能";

      rowParts.push(`
        <tr class="is-clickable" data-detail-kind="skill" data-detail-id="${esc(u.name)}">
          <td class="td-item">
            <div class="item-title">${esc(u.name)}${scopeTag}</div>
            <div class="item-desc">${esc(descLine)}</div>
          </td>
          <td class="td-ver">${fmtDateHtml(latestAt)}</td>
          ${groupCells}
          ${ghTd}
        </tr>
      `);
    }

    const pushAllBtn =
      !single && canHelperAct("push") && currentHasPushable
        ? `<button class="btn-outline" type="button" data-sync-action="push" data-sync-kind="bundle" data-sync-id="all-local">全部上传至 GitHub</button>`
        : "";

    const orcaNote =
      data.local_device?.meta?.orca_detected
        ? `<div class="rule-sub-alert"><span>已检测到本机安装了 Orca：Orca 自动复用 Claude Code / Codex / OpenCode 的 Skills 与规则目录，对齐上述工具即自动生效。</span></div>`
        : "";

    return `
      <section>
        <div class="exhibit-head">
          <div>
            <h1 class="action-title">${esc(headline)}</h1>
            ${legendHtml(single)}
          </div>
          ${pushAllBtn}
        </div>
        <div class="table-wrap">
          <table class="c-table">
            ${renderAdaptiveHeaders("Skill", "最新版本", groups, single)}
            <tbody>${rowParts.join("") || `<tr><td colspan="${totalCols}" class="loading">暂未检测到自定义 Skills，放入任意已安装 AI 工具的 skills 目录即可自动发现。</td></tr>`}</tbody>
          </table>
        </div>
        ${orcaNote}
      </section>
    `;
  }

  // -------------------------------------------------------------------------
  // Exhibit 2: Global Rules
  // -------------------------------------------------------------------------

  function renderRulesExhibit(data) {
    const single = isSingleMachineView(data);
    const groups = buildDeviceGroups(data);
    const local = data.local_device;
    const rules = local.rules || {};
    const src = rules.canonical_source || {};
    const baseline = data.cross_device_diff?.rules_baseline || {
      canonical_sha_short: src.sha256_short,
      canonical_at: src.mtime,
      in_origin_main: Boolean(src.in_git_repo),
    };
    const ghSynced = Boolean(baseline.in_origin_main) && baseline.canonical_source !== "device_ahead";
    const canAlignLocal = canHelperAct("align_local");
    const canPullRules = Boolean(!single && ghSynced && canHelperAct("pull"));
    const canPushRules = Boolean(!single && !ghSynced && canHelperAct("push"));

    let allAligned = true;
    const cells = groups
      .map((g, gIdx) =>
        g.apps
          .map((aid, aIdx) => {
            const sepCls = !single && gIdx > 0 && aIdx === 0 ? "group-sep" : "";
            const curCls = currentColClasses(g, aIdx, single);
            const devSrc = g.device?.rules?.canonical_source || {};
            const matchesBase =
              single || !baseline.canonical_sha_short || !devSrc.sha256_short
                ? true
                : devSrc.sha256_short === baseline.canonical_sha_short;

            if (!matchesBase) {
              allAligned = false;
              const oldLbl = fmtShortDay(devSrc.mtime) || "旧版";
              const cell = g.isCurrent && canPullRules ? actionErrBtn("rule", "global-rules", oldLbl, "pull") : errMark(oldLbl);
              return `<td class="td-center ${sepCls} ${curCls}">${cell}</td>`;
            }

            const client = (g.device?.clients || []).find((c) => c.id === aid);
            const st = client?.rules_status || "missing";
            if (st === "synced" || st === "source_synced") {
              return `<td class="td-center ${sepCls} ${curCls}">${checkMark()}</td>`;
            }
            if (st === "not_supported") {
              return `<td class="td-center ${sepCls} ${curCls}">${dashMark()}</td>`;
            }
            allAligned = false;
            const lbl = st === "missing" ? "未配置" : "有差异";
            const act = g.isCurrent && canAlignLocal ? "align_local" : g.isCurrent && canPullRules ? "pull" : null;
            const cell = act ? actionErrBtn("rule", "global-rules", lbl, act, aid) : errMark(lbl);
            return `<td class="td-center ${sepCls} ${curCls}">${cell}</td>`;
          })
          .join("")
      )
      .join("");

    const ghTd = single
      ? ""
      : `<td class="td-center group-sep">${
          ghSynced ? checkMark() : canPushRules ? actionErrBtn("rule", "global-rules", "未上传", "push") : errMark("未上传")
        }</td>`;

    const headline = !src.sha256_short
      ? "尚未检测到全局协作规则文件"
      : single
      ? allAligned
        ? `本机 ${groups[0].apps.length} 款 AI 工具的全局规则已全部对齐`
        : "部分 AI 工具的全局规则存在差异，点击红叉可无损对齐"
      : !ghSynced
      ? "全局规则有本机更新，尚未上传至 GitHub"
      : allAligned
      ? "所有已接入电脑与 GitHub 的全局规则均已对齐"
      : "部分电脑或 AI 工具的全局规则待拉取更新";

    const digest = rules.digest || [];
    const inlineCodeFmt = (txt) => esc(txt).replace(/`([^`]+)`/g, "<code>$1</code>");
    const digestRows = digest
      .map(
        (g) => `
        <div class="digest-row">
          <div class="digest-topic">${esc(g.topic)}</div>
          <ul class="digest-items">${g.items.map((it) => `<li>${inlineCodeFmt(it)}</li>`).join("")}</ul>
        </div>`
      )
      .join("");

    const alignBtn =
      single && !allAligned && canAlignLocal && src.sha256_short
        ? `<button class="btn-outline" type="button" data-sync-action="align_local" data-sync-kind="rule" data-sync-id="global-rules">一键无损对齐全部工具</button>`
        : canPushRules
        ? `<button class="btn-outline" type="button" data-sync-action="push" data-sync-kind="rule" data-sync-id="global-rules">上传规则至 GitHub</button>`
        : "";

    return `
      <section>
        <div class="exhibit-head">
          <div>
            <h1 class="action-title">${esc(headline)}</h1>
            ${legendHtml(single)}
          </div>
          ${alignBtn}
        </div>
        <div class="table-wrap">
          <table class="c-table">
            ${renderAdaptiveHeaders("规则文档", "最新版本", groups, single)}
            <tbody>
              <tr class="is-clickable" data-detail-kind="rule" data-detail-id="global-rules">
                <td class="td-item">
                  <div class="item-title">全局协作规则</div>
                  <div class="item-desc">通过独立标记块无损同步，自动保留各 AI 工具原有个人记忆与专属配置</div>
                </td>
                <td class="td-ver">${fmtDateHtml(baseline.canonical_at || src.mtime)}</td>
                ${cells}
                ${ghTd}
              </tr>
            </tbody>
          </table>
        </div>
        ${
          digest.length
            ? `<div class="digest-block">
                <div class="digest-head">
                  <h2>当前生效规则条纲（共 ${digest.reduce((a, g) => a + g.items.length, 0)} 条）</h2>
                  <button class="link-btn" type="button" data-detail-kind="rule" data-detail-id="global-rules">查看原始全文</button>
                </div>
                <div class="digest-list">${digestRows}</div>
              </div>`
            : ""
        }
      </section>
    `;
  }

  // -------------------------------------------------------------------------
  // Exhibit 3: Scheduled Tasks / Automations
  // -------------------------------------------------------------------------

  function renderTasksExhibit(data) {
    const single = isSingleMachineView(data);
    const devices = single ? [data.local_device] : data.devices?.length ? data.devices : [data.local_device];
    const activeDev = getActiveTaskDevice(data) || devices[0];
    const activeDevId = activeDev?.device?.id || "";
    const currentDevId = getCurrentDeviceId(data);

    const allAutos = activeDev?.automations || [];
    const activeAutos = allAutos.filter((a) => a.status === "ACTIVE" && !a.one_time);
    const list = ui.showAllTasks ? allAutos : activeAutos;
    const sorted = [...list].sort(
      (a, b) =>
        String(a.agent_label || a.agent).localeCompare(String(b.agent_label || b.agent)) ||
        (a.status === "ACTIVE" ? 0 : 1) - (b.status === "ACTIVE" ? 0 : 1) ||
        String(a.short_name || a.name).localeCompare(String(b.short_name || b.name))
    );

    const colSpan = single ? 4 : 5;
    const rowParts = [];
    let lastAgent = null;
    for (const a of sorted) {
      const aLabel = a.agent_label || a.agent || "自动化";
      if (aLabel !== lastAgent) {
        lastAgent = aLabel;
        rowParts.push(`<tr class="cat-row"><td colspan="${colSpan}">${esc(aLabel)}</td></tr>`);
      }
      const statusCell = a.status === "ACTIVE" ? checkMark() : errMark("暂停");
      const timeCell = a.last_run_at ? fmtDateHtml(a.last_run_at) : dashMark();
      const ghTd = single ? "" : `<td class="td-center">${a.syncs_github ? checkMark() : dashMark()}</td>`;
      const onceTag = ui.showAllTasks && a.one_time ? '<span class="tag-once">一次性</span>' : "";
      rowParts.push(`
        <tr class="is-clickable" data-detail-kind="task" data-detail-id="${esc(a.id)}">
          <td class="td-item">
            <div class="item-title">${esc(a.short_name || a.name)}${onceTag}</div>
            <div class="item-desc">${esc(a.short_desc || "")}</div>
          </td>
          <td class="td-center">${statusCell}</td>
          <td class="td-sched">${esc(a.schedule_human || "—")}</td>
          <td class="td-ver">${timeCell}</td>
          ${ghTd}
        </tr>
      `);
    }

    const totalActive = devices.reduce(
      (sum, d) => sum + (d.automations || []).filter((a) => a.status === "ACTIVE" && !a.one_time).length,
      0
    );
    const headline = single
      ? totalActive > 0
        ? `本机共有 ${totalActive} 项定时任务运行中`
        : "本机暂无运行中的定时任务"
      : `共 ${totalActive} 项定时任务运行中`;

    const tabsBar =
      !single && devices.length > 1
        ? `<div class="device-tabs-bar">
            <div class="device-tabs" role="tablist">
              ${devices
                .map((d) => {
                  const id = d.device.id;
                  const actCount = (d.automations || []).filter((a) => a.status === "ACTIVE" && !a.one_time).length;
                  const badge = ui.showAllTasks ? (d.automations || []).length : actCount;
                  const tag = currentDevId === id ? '<span class="this-device-tag">本机</span>' : "";
                  return `<button class="device-tab" type="button" role="tab" aria-selected="${id === activeDevId ? "true" : "false"}" data-task-device-tab="${esc(id)}"><span>${esc(d.device.short_label || d.device.display_name)}</span>${tag}<span class="device-tab-count">${badge}</span></button>`;
                })
                .join("")}
            </div>
          </div>`
        : "";

    return `
      <section>
        <div class="exhibit-head">
          <div>
            <h1 class="action-title">${esc(headline)}</h1>
            <div class="legend">
              <span class="legend-item"><span class="mark mark-ok">${SVG_CHECK}</span>运行中</span>
              <span class="legend-item"><span class="mark mark-err">${SVG_CROSS}</span>已暂停</span>
              <span class="legend-item"><span class="mark-dash">—</span>暂无运行记录</span>
            </div>
          </div>
        </div>
        ${tabsBar}
        <div class="table-wrap">
          <table class="c-table task-table">
            <thead>
              <tr>
                <th class="th-left">任务名与说明</th>
                <th>状态</th>
                <th class="th-left" style="padding-left:8px;">周期</th>
                <th>上次运行</th>
                ${single ? "" : "<th>推送 GitHub</th>"}
              </tr>
            </thead>
            <tbody>${rowParts.join("") || `<tr><td colspan="${colSpan}" class="loading">当前没有定时任务记录（支持扫描 Codex、Antigravity、WorkBuddy、OpenClaw、Hermes 与 macOS 后台任务）</td></tr>`}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  // -------------------------------------------------------------------------
  // Modals: Markdown Detail (+ Skill Scope Toggle), Sync Plan, Onboarding,
  //         Progressive Cross-Device Guide, Zero-Login Feedback
  // -------------------------------------------------------------------------

  function renderMarkdownLite(md) {
    const lines = String(md || "").split("\n");
    const out = [];
    let inList = false;
    let inCode = false;
    let codeBuf = [];
    const inlineFmt = (s) =>
      esc(s)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    const closeList = () => {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
    };
    for (const raw of lines) {
      if (raw.trim().startsWith("```")) {
        closeList();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          out.push(`<pre><code>${esc(codeBuf.join("\n"))}</code></pre>`);
          inCode = false;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(raw);
        continue;
      }
      const line = raw.trimEnd();
      if (!line.trim()) {
        closeList();
        continue;
      }
      const hm = line.match(/^(#{1,4})\s+(.+)/);
      if (hm) {
        closeList();
        out.push(`<h${hm[1].length}>${inlineFmt(hm[2])}</h${hm[1].length}>`);
        continue;
      }
      const lm = line.match(/^[-*]\s+(.+)/);
      if (lm) {
        if (!inList) {
          out.push("<ul>");
          inList = true;
        }
        out.push(`<li>${inlineFmt(lm[1])}</li>`);
        continue;
      }
      closeList();
      out.push(`<p>${inlineFmt(line)}</p>`);
    }
    closeList();
    if (inCode && codeBuf.length) out.push(`<pre><code>${esc(codeBuf.join("\n"))}</code></pre>`);
    return out.join("");
  }

  function openModal(title, html) {
    elModalTitle.textContent = title;
    elModalBody.innerHTML = html;
    elModal.hidden = false;
    document.body.classList.add("modal-open");
  }

  function closeModal() {
    elModal.hidden = true;
    document.body.classList.remove("modal-open");
  }

  async function openDetailModal(kind, id) {
    openModal(id, '<div class="loading">正在读取详情…</div>');
    try {
      let detail = null;
      if (ui.viewMode === "byo_github") {
        detail = ui.byoDetails[`${kind}:${id}`] || null;
      } else if (ui.helperConnected && ui.viewMode !== "demo") {
        const res = await fetch(`${HELPER_BASE}/detail?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`, {
          cache: "no-store",
        });
        if (res.ok) detail = (await res.json()).detail;
      } else {
        const res = await fetch(`/api/detail?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`, {
          cache: "no-store",
        });
        if (res.ok) detail = (await res.json()).detail;
      }
      if (!detail) throw new Error("未找到详情内容");

      elModalTitle.textContent = detail.title;
      const sens = detail.sensitivity || {};
      const isLocalOnly = detail.scope === "local_only" || sens.local_only;
      let scopeBar = "";
      if (kind === "skill") {
        const toggleBtn = canHelperAct("scope_toggle")
          ? `<button id="btn-toggle-scope" class="btn-outline" type="button" data-next-scope="${isLocalOnly ? "shared" : "local_only"}">${
              isLocalOnly ? "改为允许跨电脑同步" : "设为仅本机保留"
            }</button>`
          : "";
        if (isLocalOnly) {
          scopeBar = `<div class="sensitivity-bar"><span><strong>仅本机保留：</strong>${esc(
            sens.reason_summary || "该技能不会上传至 GitHub，仅在本机各 AI 工具间安全对齐"
          )}</span>${toggleBtn}</div>`;
        } else if (toggleBtn) {
          scopeBar = `<div class="sensitivity-bar is-shared"><span>同步策略：允许跨电脑同步（如涉及公司内部信息，可随时设为仅本机保留）</span>${toggleBtn}</div>`;
        }
      }

      const filesHtml =
        detail.files && detail.files.length > 1
          ? `<details class="detail-files"><summary>包含 ${detail.file_count} 个文件</summary><ul>${detail.files
              .map((f) => `<li>${esc(f)}</li>`)
              .join("")}</ul></details>`
          : "";

      elModalBody.innerHTML = `
        <div class="detail-meta">
          <span>${esc(detail.subtitle || "")}</span>
          <span class="tnum">${detail.updated_at ? `最近更新 ${esc(fmtDate(detail.updated_at))}` : ""}</span>
        </div>
        ${scopeBar}
        <div class="md-view">${renderMarkdownLite(detail.markdown || "")}</div>
        ${filesHtml}
      `;

      document.getElementById("btn-toggle-scope")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        const nextScope = btn.getAttribute("data-next-scope");
        btn.disabled = true;
        btn.textContent = "保存中…";
        try {
          const r = await fetch(`${HELPER_BASE}/config/skill-scope`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Agent-Sync-Confirm": "1",
              "X-Agent-Sync-Token": ui.helperToken || "",
            },
            body: JSON.stringify({ skill: id, scope: nextScope }),
          });
          const out = await r.json().catch(() => ({}));
          if (!r.ok || !out.ok) throw new Error(out.error || `HTTP ${r.status}`);
          await load({ silent: true, skipHelperSync: true });
          closeModal();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = `切换失败：${err.message}`;
        }
      });
    } catch (err) {
      elModalBody.innerHTML = `<div class="loading">无法读取详情：${esc(err.message)}</div>`;
    }
  }

  async function openSyncPlanModal(kind, id, action = "align_local", clientId = "") {
    if (!ui.helperConnected) {
      openOnboardModal();
      return;
    }
    const titleMap = {
      align_local: "确认本机对齐",
      pull: "确认从 GitHub 同步到本机",
      push: "确认上传到 GitHub",
    };
    openModal(titleMap[action] || "确认同步", '<div class="loading">正在生成改动预览…</div>');
    try {
      const qs = new URLSearchParams({ action, kind, id });
      if (clientId) qs.set("client", clientId);
      const res = await fetch(`${HELPER_BASE}/action-plan?${qs.toString()}`, { cache: "no-store" });
      const payload = await res.json().catch(() => ({}));
      const plan = payload.plan;
      if (!plan) throw new Error(payload.error || `HTTP ${res.status}`);

      elModalTitle.textContent = plan.title;
      const diffHtml =
        plan.diff_preview && plan.diff_preview.length
          ? `<pre class="json-pre" style="margin-bottom:14px">${esc(plan.diff_preview.join("\n"))}</pre>`
          : "";

      elModalBody.innerHTML = `
        <div class="plan-box">
          <div class="detail-meta"><span>目标：${esc(plan.target)}</span></div>
          <p>${esc(plan.summary)}</p>
          ${plan.files?.length ? `<div class="plan-files">${plan.files.map((f) => esc(f)).join("<br>")}</div>` : ""}
          <ul>${(plan.steps || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ul>
          ${diffHtml}
          <div id="plan-msg" class="plan-msg" hidden></div>
          <div class="plan-actions">
            <button id="btn-plan-cancel" class="btn-outline" type="button">取消</button>
            ${plan.read_only_plan ? "" : `<button id="btn-plan-confirm" class="btn-navy" type="button">${esc(plan.action_label)}</button>`}
          </div>
        </div>
      `;

      document.getElementById("btn-plan-cancel")?.addEventListener("click", closeModal);
      const btnConfirm = document.getElementById("btn-plan-confirm");
      if (btnConfirm) {
        btnConfirm.addEventListener("click", async () => {
          btnConfirm.disabled = true;
          btnConfirm.textContent = "执行中…";
          const elMsg = document.getElementById("plan-msg");
          try {
            const r = await fetch(`${HELPER_BASE}/apply-action`, {
              method: "POST",
              cache: "no-store",
              headers: {
                "Content-Type": "application/json",
                "X-Agent-Sync-Confirm": "1",
                "X-Agent-Sync-Token": ui.helperToken || "",
              },
              body: JSON.stringify({ action, kind, id, target_client: clientId || null, confirmed: true }),
            });
            const out = await r.json().catch(() => ({}));
            if (!r.ok || !out.ok) throw new Error(out.error || `HTTP ${r.status}`);
            elMsg.textContent = out.message || "同步完成";
            elMsg.classList.add("is-ok");
            elMsg.hidden = false;
            await load({ silent: true, skipHelperSync: true });
            setTimeout(closeModal, 900);
          } catch (err) {
            elMsg.textContent = err.message;
            elMsg.classList.remove("is-ok");
            elMsg.hidden = false;
            btnConfirm.disabled = false;
            btnConfirm.textContent = plan.action_label;
          }
        });
      }
    } catch (err) {
      elModalBody.innerHTML = `<div class="loading">无法生成预览：${esc(err.message)}</div>`;
    }
  }

  function wireCopyBtn(btnId, text, eventName) {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        const old = btn.textContent;
        btn.textContent = "已复制";
        if (eventName) trackEvent(eventName, { os: ENV_INFO.os, browser: ENV_INFO.browser });
        setTimeout(() => {
          btn.textContent = old;
        }, 1500);
      } catch {
        btn.textContent = "请手动选中复制";
      }
    });
  }

  function openOnboardModal() {
    const prompts = ui.state?.prompts || buildDefaultPrompts();
    const origin = getPublicBoardOrigin();
    const cmdLine = `curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}`;
    const uninstallCmd = prompts.uninstall_command || "python3 ~/.agent-sync/bin/uninstall_helper.py";

    function renderTab(tab) {
      if (tab === "prompt") {
        return `
          <div class="modal-meta">
            <span>复制发给电脑上的任意 AI 工具（Claude Code / Cursor / Codex / Antigravity 等），自动完成本机单机接入</span>
            <button id="btn-copy-install" class="btn-navy" type="button">复制 Prompt</button>
          </div>
          <pre class="prompt-pre">${esc(prompts.install_single)}</pre>
          <div class="guide-note">
            <strong>安全与边界说明：</strong>仅支持 macOS（V1），零密码、无需 GitHub 账号、无需部署 Vercel；所有数据与本地备份留在 <code>~/.agent-sync/</code>，随时可运行 <code>${esc(uninstallCmd)}</code> 一键彻底卸载。
            ${
              ENV_INFO.isSafari
                ? `<br><strong>Safari 用户提示：</strong>装完后直接访问 <a href="http://127.0.0.1:${HELPER_PORT}" target="_blank" rel="noopener">http://127.0.0.1:${HELPER_PORT}</a> 即可离线使用。`
                : ""
            }
          </div>
        `;
      }
      return `
        <div class="modal-meta">
          <span>也可以直接在 macOS 终端运行这一行安装命令</span>
          <button id="btn-copy-cmd" class="btn-navy" type="button">复制终端命令</button>
        </div>
        <pre class="prompt-pre">${esc(cmdLine)}</pre>
        <div class="guide-note">
          <strong>一键卸载命令：</strong><code>${esc(uninstallCmd)}</code>（停止开机自启服务并移除助手程序，完整保留所有 AI 工具原有文件与备份）。<br>
          <strong>已适配 AI 工具：</strong>Claude Code、Cursor、Codex、Antigravity、WorkBuddy、OpenClaw、Hermes、OpenCode、Windsurf（Orca 自动复用 Claude Code / Codex / OpenCode 目录；其他小众工具支持在 <code>~/.agent-sync/config.json</code> 的 <code>custom_clients</code> 中自定义添加）。
        </div>
      `;
    }

    openModal("接入我的电脑（单机免登录版）", "");
    function mount(tab) {
      elModalBody.innerHTML = `
        <div class="modal-tabs">
          <button class="modal-tab ${tab === "prompt" ? "active" : ""}" type="button" data-otab="prompt">一句 Prompt 自动装（推荐）</button>
          <button class="modal-tab ${tab === "manual" ? "active" : ""}" type="button" data-otab="manual">终端命令 · 适配列表 · 卸载</button>
        </div>
        ${renderTab(tab)}
      `;
      elModalBody.querySelectorAll("[data-otab]").forEach((b) =>
        b.addEventListener("click", () => mount(b.getAttribute("data-otab")))
      );
      wireCopyBtn("btn-copy-install", prompts.install_single, "copy_install_prompt");
      wireCopyBtn("btn-copy-cmd", cmdLine, "copy_install_cmd");
    }
    mount("prompt");
  }

  function openCrossDeviceModal(defaultTab = "computer") {
    trackEvent("open_cross_device_guide", { from_mode: ui.viewMode });
    const repoName = ui.state?.repo?.name || null;
    const prompts = ui.state?.prompts || buildDefaultPrompts(repoName);
    const savedByo = readByoConfig();

    openModal(repoName ? "跨电脑同步与远程查看" : "开启跨电脑同步（无需部署 Vercel）", "");

    function mount(tab) {
      let content = "";
      if (tab === "computer") {
        const promptToShow = repoName ? prompts.join_second_device : prompts.enable_cross_device;
        const metaText = repoName
          ? `当前已绑定私有仓库 ${repoName}。复制下方 Prompt 发给第 2 台电脑上的 AI，即可完成接入`
          : "第 1 步：把下方 Prompt 发给当前电脑的 AI，自动用你自己的 GitHub 私有库开启同步（免设密码、零费用）";
        content = `
          <div class="modal-meta">
            <span>${esc(metaText)}</span>
            <button id="btn-copy-cross" class="btn-navy" type="button">复制 Prompt</button>
          </div>
          <pre class="prompt-pre">${esc(promptToShow)}</pre>
          <div class="guide-note">
            <strong>为什么不需要密码也不需要 Vercel？</strong>两台电脑的本机助手（<code>http://127.0.0.1:${HELPER_PORT}</code>）直接通过你自己的 GitHub 私有库双向同步状态与差异，数据不经过任何第三方服务器。<br>
            <strong>公司内部技能自动保护：</strong>命中内网域名、凭据或内部声明的技能默认标记为「仅本机保留」，绝不会上传到 GitHub。
          </div>
        `;
      } else {
        content = `
          <p class="auth-sub" style="margin-top:0">如果你想在<strong>手机或未装助手的浏览器</strong>远程只读查看多台电脑状态，可直接连接你自己的 GitHub 私有库。凭据仅保存在当前浏览器本地，直接请求 GitHub，绝不发给作者服务器。</p>
          <form id="byo-form" class="byo-form">
            <div>
              <label class="fb-label" for="byo-repo">你的 GitHub 私有仓库（格式：用户名/仓库名）</label>
              <input id="byo-repo" class="auth-input" type="text" placeholder="例如：alice/agent-sync-data" value="${esc(savedByo?.repo || repoName || "")}" required>
            </div>
            <div>
              <label class="fb-label" for="byo-token">仅限该仓库的只读 Fine-Grained Token（Contents: Read-only）</label>
              <input id="byo-token" class="auth-input" type="password" placeholder="github_pat_..." required>
            </div>
            <div>
              <label class="fb-label" for="byo-lock-pin">本机解锁口令（选填，公用电脑建议设置；仅在浏览器本地加密 Token）</label>
              <input id="byo-lock-pin" class="auth-input" type="password" placeholder="留空则免密直接记住">
            </div>
            <div id="byo-msg" class="plan-msg" hidden></div>
            <div class="plan-actions">
              ${savedByo ? '<button id="btn-byo-remove" class="btn-outline" type="button">清除已保存配置</button>' : ""}
              <button id="btn-byo-submit" class="btn-navy" type="submit">直连 GitHub 查看</button>
            </div>
          </form>
        `;
      }

      elModalBody.innerHTML = `
        <div class="modal-tabs">
          <button class="modal-tab ${tab === "computer" ? "active" : ""}" type="button" data-ctab="computer">电脑端跨设备同步（免密码）</button>
          <button class="modal-tab ${tab === "remote" ? "active" : ""}" type="button" data-ctab="remote">远程只读查看（手机/其他浏览器）</button>
        </div>
        ${content}
      `;

      elModalBody.querySelectorAll("[data-ctab]").forEach((b) =>
        b.addEventListener("click", () => mount(b.getAttribute("data-ctab")))
      );
      wireCopyBtn("btn-copy-cross", repoName ? prompts.join_second_device : prompts.enable_cross_device, "copy_cross_device_prompt");

      document.getElementById("btn-byo-remove")?.addEventListener("click", () => {
        writeStorage(LS_BYO_KEY, null);
        ui.byoUnlockedToken = null;
        closeModal();
        load();
      });

      document.getElementById("byo-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const repo = (document.getElementById("byo-repo")?.value || "").trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
        const token = (document.getElementById("byo-token")?.value || "").trim();
        const pin = (document.getElementById("byo-lock-pin")?.value || "").trim();
        const msgEl = document.getElementById("byo-msg");
        const submitBtn = document.getElementById("btn-byo-submit");
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
          msgEl.textContent = "仓库格式应为 用户名/仓库名";
          msgEl.hidden = false;
          return;
        }
        submitBtn.disabled = true;
        submitBtn.textContent = "验证连接中…";
        msgEl.hidden = true;
        try {
          await loadByoGitHubBoard(repo, token);
          if (pin) {
            const encrypted = await encryptSecretWithPin(token, pin);
            writeStorage(LS_BYO_KEY, JSON.stringify({ repo, encrypted }));
          } else {
            writeStorage(LS_BYO_KEY, JSON.stringify({ repo, token }));
          }
          ui.viewMode = "byo_github";
          closeModal();
          await load();
        } catch (err) {
          msgEl.textContent = err.message;
          msgEl.hidden = false;
          submitBtn.disabled = false;
          submitBtn.textContent = "直连 GitHub 查看";
        }
      });
    }

    mount(defaultTab);
  }

  function buildDiagnostics() {
    return {
      os: ENV_INFO.os,
      browser: ENV_INFO.browser,
      view_mode: ui.viewMode,
      helper_connected: ui.helperConnected,
      helper_version: ui.helperVersion || "none",
      client_count: (ui.state?.local_device?.clients || []).length,
      active_tab: ui.activeTab,
      app_version: APP_VERSION,
    };
  }

  function openFeedbackModal() {
    const diag = buildDiagnostics();
    const categories = [
      { id: "bug", label: "问题报错" },
      { id: "feature", label: "功能建议" },
      { id: "adapter", label: "新工具适配" },
    ];
    let selectedCat = "bug";

    openModal(
      "反馈与报错（无需登录）",
      `
        <form id="fb-form" class="fb-form">
          <div>
            <span class="fb-label">反馈类型</span>
            <div class="fb-pills">
              ${categories
                .map(
                  (c) =>
                    `<button class="fb-pill ${c.id === selectedCat ? "active" : ""}" type="button" data-fb-cat="${c.id}">${esc(
                      c.label
                    )}</button>`
                )
                .join("")}
            </div>
          </div>
          <div>
            <label class="fb-label" for="fb-message">想说什么（必填）</label>
            <textarea id="fb-message" class="fb-textarea" maxlength="1500" placeholder="例如：安装报错贴这里、希望支持 Windows / 某款新 Agent，或任何使用建议…" required></textarea>
          </div>
          <div>
            <label class="fb-label" for="fb-contact">联系方式（选填，邮箱或微信号，仅作者可见，绝不公开）</label>
            <input id="fb-contact" class="auth-input" type="text" maxlength="120" placeholder="方便回复你的邮箱或微信号（可留空）">
          </div>
          <input id="fb-hp" class="hp-field" type="text" tabindex="-1" autocomplete="off" aria-hidden="true">
          <details class="fb-diag">
            <summary>自动附带的匿名环境信息（不含任何文件路径、技能名或密钥）</summary>
            <pre>${esc(JSON.stringify(diag, null, 2))}</pre>
          </details>
          <div id="fb-msg" class="plan-msg" hidden></div>
          <div class="plan-actions">
            <button id="btn-fb-cancel" class="btn-outline" type="button">取消</button>
            <button id="btn-fb-submit" class="btn-navy" type="submit">提交反馈</button>
          </div>
        </form>
      `
    );

    elModalBody.querySelectorAll("[data-fb-cat]").forEach((pill) => {
      pill.addEventListener("click", () => {
        selectedCat = pill.getAttribute("data-fb-cat");
        elModalBody.querySelectorAll("[data-fb-cat]").forEach((p) => p.classList.toggle("active", p === pill));
      });
    });

    document.getElementById("btn-fb-cancel")?.addEventListener("click", closeModal);
    document.getElementById("fb-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const message = (document.getElementById("fb-message")?.value || "").trim();
      const contact = (document.getElementById("fb-contact")?.value || "").trim();
      const website = document.getElementById("fb-hp")?.value || "";
      const msgEl = document.getElementById("fb-msg");
      const btn = document.getElementById("btn-fb-submit");

      if (message.length < 3) {
        msgEl.textContent = "请至少输入 3 个字描述你的反馈";
        msgEl.hidden = false;
        return;
      }

      btn.disabled = true;
      btn.textContent = "提交中…";
      msgEl.hidden = true;
      msgEl.classList.remove("is-ok");

      const endpoint = ui.helperSameOrigin ? `${getPublicBoardOrigin()}/api/feedback` : "/api/feedback";
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            category: selectedCat,
            message,
            contact,
            website,
            diagnostics: diag,
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok || !out.ok) {
          throw new Error(out.error || `提交失败（HTTP ${res.status}）`);
        }
        trackEvent("submit_feedback", { category: selectedCat, mode: ui.viewMode });
        msgEl.textContent = out.message || "已收到你的反馈，感谢！";
        msgEl.classList.add("is-ok");
        msgEl.hidden = false;
        setTimeout(closeModal, 1100);
      } catch (err) {
        msgEl.textContent = err.message || "网络异常，请稍后重试";
        msgEl.hidden = false;
        btn.disabled = false;
        btn.textContent = "提交反馈";
      }
    });
  }

  // -------------------------------------------------------------------------
  // Render Pipeline & Event Wiring
  // -------------------------------------------------------------------------

  function render() {
    const data = ui.state;
    if (!data) return;
    updateTopActions();
    if (ui.viewMode !== "demo") {
      renderNav(data);
    }

    let innerHtml = "";
    if (ui.activeTab === "skills") innerHtml = renderSkillsExhibit(data);
    else if (ui.activeTab === "rules") innerHtml = renderRulesExhibit(data);
    else innerHtml = renderTasksExhibit(data);

    if (ui.viewMode === "demo") {
      elApp.innerHTML = renderLandingPage(data, innerHtml);
      const prompts = data.prompts || buildDefaultPrompts();
      const origin = getPublicBoardOrigin();
      const cmdLine = `curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}`;

      const heroCopyBtn = document.getElementById("btn-hero-copy-prompt");
      heroCopyBtn?.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(prompts.install_single);
          heroCopyBtn.classList.add("is-copied");
          const span = heroCopyBtn.querySelector("span");
          if (span) span.textContent = "已复制！粘贴给任意 AI 工具即可安装";
          trackEvent("copy_install_prompt", { source: "hero", os: ENV_INFO.os });
          setTimeout(() => {
            heroCopyBtn.classList.remove("is-copied");
            if (span) span.textContent = "复制安装 Prompt（30 秒接入）";
          }, 2400);
        } catch {
          openOnboardModal();
        }
      });

      wireCopyBtn("btn-hero-copy-cmd", cmdLine, "copy_install_cmd");

      elApp.querySelectorAll("[data-demo-tab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          ui.activeTab = btn.getAttribute("data-demo-tab");
          render();
        });
      });
    } else {
      elApp.innerHTML = `<div class="wrap">${innerHtml}</div>`;
    }

    elApp.querySelectorAll("[data-demo-layout]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ui.demoLayout = btn.getAttribute("data-demo-layout");
        render();
      });
    });

    elApp.querySelectorAll("[data-open-onboard]").forEach((btn) => {
      btn.addEventListener("click", openOnboardModal);
    });

    elApp.querySelectorAll("[data-sync-kind]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openSyncPlanModal(
          btn.getAttribute("data-sync-kind"),
          btn.getAttribute("data-sync-id"),
          btn.getAttribute("data-sync-action") || "align_local",
          btn.getAttribute("data-sync-client") || ""
        );
      });
    });

    elApp.querySelectorAll("[data-task-device-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ui.activeTaskDeviceId = btn.getAttribute("data-task-device-tab");
        ui.userPickedTaskDevice = true;
        render();
      });
    });

    elApp.querySelectorAll("[data-detail-kind]").forEach((row) => {
      row.addEventListener("click", () => {
        openDetailModal(row.getAttribute("data-detail-kind"), row.getAttribute("data-detail-id"));
      });
    });
  }

  elBtnRemoteView?.addEventListener("click", () => openCrossDeviceModal("remote"));
  elBtnOnboard?.addEventListener("click", openOnboardModal);
  elBtnCrossDevice?.addEventListener("click", () => openCrossDeviceModal("computer"));
  elBtnHelperStatus?.addEventListener("click", openOnboardModal);
  elBtnFeedback?.addEventListener("click", openFeedbackModal);
  elBtnFooterFeedback?.addEventListener("click", openFeedbackModal);
  elBtnFooterRemote?.addEventListener("click", () => openCrossDeviceModal("remote"));

  elBtnLogout?.addEventListener("click", async () => {
    if (ui.viewMode === "byo_github") {
      writeStorage(LS_BYO_KEY, null);
      ui.byoUnlockedToken = null;
      await load();
      return;
    }
    try {
      await fetch("/api/auth", { method: "DELETE" });
    } catch {
      // ignore
    }
    ui.state = null;
    renderPasscodeGate();
  });

  elBtnCloseModal?.addEventListener("click", closeModal);
  elModal?.addEventListener("click", (e) => {
    if (e.target === elModal) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !elModal.hidden) closeModal();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") scheduleAutoRefresh("visibility");
  });
  window.addEventListener("focus", () => scheduleAutoRefresh("focus"));

  function updateStickyShadow() {
    if (!elStickyChrome) return;
    elStickyChrome.classList.toggle("is-scrolled", window.scrollY > 4);
  }
  window.addEventListener("scroll", updateStickyShadow, { passive: true });
  updateStickyShadow();

  load();
})();
