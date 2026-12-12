(() => {
  const APP_VERSION = "2.2.2";
  const HELPER_RELEASE = "2.2.0";
  const AGENT_EXAMPLES = "WorkBuddy、Antigravity、Codex 或 Claude Code";
  const params = new URLSearchParams(window.location.search);
  const initTab = params.get("tab");
  const DEFAULT_BOARD_ORIGIN = "https://agentsync.vip";
  const HELPER_PORT = "4392";
  const isLocalHostOrigin =
    window.location.protocol === "http:" && ["127.0.0.1", "localhost"].includes(window.location.hostname);
  // Only the bare public domain chooses a destination. Explicit guides never contact the helper.
  const publicRoot = !isLocalHostOrigin && location.pathname === "/";
  let guide = params.get("demo") === "1" || (publicRoot && params.get("guide") === "install")
    || (!isLocalHostOrigin && !publicRoot && !/^\/board\/?$/.test(location.pathname));
  const remoteOnly = !guide && params.get("remote") === "1";
  const DEFAULT_HELPER_BASE = `http://127.0.0.1:${HELPER_PORT}`;
  let HELPER_BASE = isLocalHostOrigin ? window.location.origin : DEFAULT_HELPER_BASE;

  const LS_DEVICE_KEY = "agent_sync_current_device_id";
  const LS_BYO_KEY = "agent_sync_byo_github_v1";
  // Old quick toggles saved an indefinite override. Only pin an explicit choice in Appearance.
  const LS_THEME_KEY = "agent_sync_theme_mode";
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
    category: "",
    query: "",
    skillFilter: "all",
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
  const elNavStrip = document.getElementById("nav-strip");
  const elBtnOpenBoard = document.getElementById("btn-open-board");

  const elBtnHelperStatus = document.getElementById("btn-helper-status");
  const elBtnTheme = document.getElementById("btn-theme");
  const elModal = document.getElementById("sheet");
  const elModalTitle = document.getElementById("modal-title");
  const elModalBody = document.getElementById("modal-body");
  const popup = document.getElementById("popover");
  let popupAnchor;
  const svg = (name, size = 18) =>
    `<svg aria-hidden="true" class="i" width="${size}" height="${size}" viewBox="0 0 24 24"><use href="#i-${name}"/></svg>`;
  const SVG_SUN = svg("Sun", 19);
  const SVG_MOON = svg("Moon", 19);
  function logo(id) {
    if (!Object.hasOwn(APP_DISPLAY, id) && id !== "github")
      return svg(id === "macos" ? "Laptop" : "SquareTerminal", 19);
    const size = id === "codex" ? 24 : 19;
    return `<svg class="logo ${id}" width="${size}" height="${size}" aria-hidden="true"><use href="#brand-${id}"/></svg>`;
  }
  const tile = (name) => `<span class="tile">${svg(name, 20)}</span>`;
  const skillIcon = (u) => {
    const category = u.category;
    if (category === "visual")
      return /front|web|网页|前端/i.test(u.name + " " + u.description) ? "PanelsTopLeft" : "ChartColumn";
    if (isLocalOnlySkill(u)) return "LockKeyhole";
    if (category === "writing") return "Feather";
    if (category === "engineering") return "CodeXml";
    if (/video|film|剪辑|视频/i.test(u.name + " " + u.description)) return "Clapperboard";
    return "Rocket";
  };
  function checkMark() {
    return `<span class="ok" aria-label="已同步" title="已同步">${svg("Check", 17)}</span>`;
  }
  function dashMark(reason = "无需同步") {
    return `<span class="skip" title="${esc(reason)}" aria-label="${esc(reason)}">—</span>`;
  }
  function gapMark(label, kind, id, action, client = "", note = "") {
    if (!action || !canHelperAct(action))
      return `<span class="warn" title="${esc(note || label)}">${esc(label)}</span>`;
    const hint = {
      align_local: "预览本机对齐，写入前自动备份",
      pull: "预览从 GitHub 同步到本机",
      push: "预览上传到 GitHub",
      accept_delete: "预览从本机删除，确认前保留当前文件",
    };
    return `<button class="warn" type="button" data-sync-kind="${esc(kind)}" data-sync-id="${esc(id)}" data-sync-action="${esc(action)}" data-sync-client="${esc(client)}" title="${esc([note, hint[action]].filter(Boolean).join(" · "))}">${esc(label)}${svg("ChevronRight", 12)}</button>`;
  }
  function command(action, content, cls = "", label = "") {
    return `<button type="button" class="${cls}" data-action="${action}" ${label ? 'aria-label="' + esc(label) + '" title="' + esc(label) + '"' : ""}>${content}</button>`;
  }
  function picker(name, icon, label) {
    return `<button type="button" class="sort" data-menu="${name}" aria-haspopup="true">${svg(icon, 16)}${esc(label)}${svg("ChevronDown", 13)}</button>`;
  }
  function closeMenu() {
    popup.hidden = true;
    popupAnchor?.setAttribute("aria-expanded", "false");
    popupAnchor = null;
  }
  function openMenu(anchor, options) {
    const same = popupAnchor === anchor;
    closeMenu();
    if (same) return;
    popupAnchor = anchor;
    anchor.setAttribute("aria-expanded", "true");
    const devices = anchor.dataset.menu === "devices";
    popup.innerHTML = options
      .map(([key, icon, text, on]) => {
        const label = `<span>${esc(text)}</span>` + (on ? '<span class="tick">' + svg("Check", 16) + "</span>" : "");
        if (devices && on) {
          const edit = command("rename", svg("Pencil", 17), "edit-device", "修改本机名称");
          return `<div class="current-device">${edit}${command(key, label, "choice", text)}</div>`;
        }
        return (devices && key === "cross" ? "<hr>" : "") + command(key, svg(icon) + label, "choice");
      })
      .join("");
    popup.hidden = false;
    const box = anchor.getBoundingClientRect();
    popup.style.left =
      Math.max(
        8,
        Math.min(
          innerWidth - popup.offsetWidth - 8,
          anchor.dataset.menu === "category" ? box.left : box.right - popup.offsetWidth,
        ),
      ) + "px";
    popup.style.top = Math.max(8, Math.min(box.bottom + 7, innerHeight - popup.offsetHeight - 8)) + "px";
    popup.querySelector(".choice")?.focus({ preventScroll: true });
  }
  function resetChrome() {
    closeMenu();
    document.body.dataset.mode = "gate";
    elBtnOpenBoard.hidden = elBtnHelperStatus.hidden = elNavStrip.hidden = true;
    elNavStrip.replaceChildren();
  }

  const browserTheme = window.matchMedia?.("(prefers-color-scheme: dark)");
  const themeNames = { auto: "跟随系统", light: "浅色", dark: "深色" };
  function readThemeMode() {
    const value = readStorage(LS_THEME_KEY);
    return value === "light" || value === "dark" ? value : "auto";
  }
  let themeMode = readThemeMode();
  function applyTheme(temporary) {
    const theme = temporary || (themeMode === "auto" ? (browserTheme?.matches ? "dark" : "light") : themeMode);
    document.documentElement.dataset.theme = theme;
    elBtnTheme.innerHTML = theme === "dark" ? SVG_SUN : SVG_MOON;
    const label = (themeMode === "auto" ? "临时切换至" : "切换至") + (theme === "dark" ? "浅色模式" : "深色模式");
    elBtnTheme.setAttribute("aria-label", label);
    elBtnTheme.title = label;
  }
  function chooseTheme(mode) {
    themeMode = mode;
    writeStorage(LS_THEME_KEY, mode === "auto" ? null : mode);
    applyTheme();
    trackEvent("toggle_theme", { theme: mode });
  }
  function followBrowser() {
    if (themeMode === "auto") applyTheme();
  }
  applyTheme();
  elBtnTheme.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    if (themeMode === "auto") applyTheme(next);
    else chooseTheme(next);
  });
  if (browserTheme?.addEventListener) browserTheme.addEventListener("change", followBrowser);
  else browserTheme?.addListener?.(followBrowser);
  window.addEventListener("storage", (e) => {
    if (e.key === LS_THEME_KEY || e.key === null) {
      themeMode = readThemeMode();
      applyTheme();
    }
  });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) {
      themeMode = readThemeMode();
      applyTheme();
    }
  });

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
    const day = fmtDate(iso);
    if (!iso) return dashMark("暂无时间记录");
    if (!/^\d{2}-\d{2} \d{2}:\d{2}$/.test(day)) return esc(day);
    return `<time datetime="${esc(iso)}">${day.slice(0, 5)} <span>${day.slice(6)}</span></time>`;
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

  function getPublicBoardOrigin() {
    if (!isLocalHostOrigin && !ui.helperSameOrigin && window.location.origin.startsWith("http")) {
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
        ui.helperCapabilities.includes(action),
    );
  }

  function getClientName(dev, cid) {
    const match = (dev?.clients || []).find((c) => c.id === cid);
    return match?.name || APP_DISPLAY[cid] || cid;
  }

  function getDeviceApps(dev) {
    const installed = (dev?.clients || []).filter((c) => c.installed !== false).map((c) => c.id);
    return installed;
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
      ["encrypt", "decrypt"],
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
      await window.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(secret)),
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
            token,
          ).catch(() => null);
          if (!fileObj?.content) return null;
          try {
            return JSON.parse(decodeB64Utf8(fileObj.content));
          } catch {
            return null;
          }
        }),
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
          token,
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
      }),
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
            rules: {
              canonical_source: { sha256_short: "remote", mtime: mainCommitAt, in_git_repo: true },
              digest: parseRuleDigestClient(mainRulesMd),
            },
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
    const install = `curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}`;
    const prepare = `1. 检查 ${DEFAULT_HELPER_BASE}/health 的 helper_version，不输出令牌。若未运行 ${HELPER_RELEASE} 或更高版本，先执行 \`${install}\`。若启动权限受限，停下并给我「终端」命令。安装后须核实 ok 和 health_ok 均为 true。`;
    return {
      install_single: [
        `请安装或覆盖升级 Agent Sync，保留本机配置并保持跨端连接。`,
        `1. 确认有 Python 3 后运行 \`${install}\`。`,
        `2. 若启动权限受限，停下并给我「终端」命令。安装后须核实 ok 和 health_ok 均为 true。`,
        `3. 打开 ${origin}/board，报告设备名、工具和技能数。保留现有技能与规则。`,
      ].join("\n"),
      upgrade: [
        `请将这台 Mac 上的 Agent Sync 本机助手升级到 ${HELPER_RELEASE} 或更高版本。保留设备标识、名称、现有同步配置、技能、全局规则和备份。`,
        `1. 先读取 ${DEFAULT_HELPER_BASE}/health 的 helper_version、device_id 和 mode，仅在本机比对，不输出令牌。如果已达到目标版本，直接验证。`,
        `2. 需要升级时，确认 Python 3 可用，执行 \`${install}\`。若 macOS 限制启动权限，请停下并给我可在「终端」执行的原命令。`,
        `3. 升级后核实安装结果 ok 和 health_ok 均为 true，重新检查运行中的版本、设备标识和同步模式，确认 ${DEFAULT_HELPER_BASE}/board 能读取本机数据。`,
        `4. 验证通过后打开 ${origin}/board，告诉我升级前后的版本。若验证失败，请说明原因和下一步。`,
      ].join("\n"),
      enable_cross_device: [
        `请在当前 Mac 上开启 Agent Sync 跨电脑同步，使用我自己的 GitHub 私有仓库。`,
        prepare,
        `2. 检查 Git 和 GitHub CLI，缺少时协助安装。运行 gh auth status -h github.com，未登录时引导我用 gh auth login -h github.com --web 授权。不要索取密码或令牌。`,
        `3. 运行 \`python3 ~/.agent-sync/bin/agent_sync_helper.py --connect-github\`，自动识别账号，创建或复用 agent-sync-data 私有仓库。只同步设备状态。`,
        `4. 仅在返回 ok 和 ledger.ok 均为 true 后打开 ${origin}/board，告诉我仓库名，并提醒我点「添加电脑」复制另一台 Mac 的提示词。`,
      ].join("\n"),
      join_second_device: repoName
        ? [
            `请把这台 Mac 接入现有的 Agent Sync 私有仓库 ${repoName}。`,
            prepare,
            `2. 检查 Git 和 GitHub CLI，缺少时协助安装。运行 gh auth status -h github.com，未登录时引导我用 gh auth login -h github.com --web 授权。不要索取密码或令牌。 请使用仓库所有者的账号。`,
            `3. 执行 \`python3 ~/.agent-sync/bin/agent_sync_helper.py --join-github ${repoName}\`。不要另建仓库或覆盖本机技能和规则。`,
            `4. 仅在返回 ok、ledger.ok 均为 true 且 connected_peers 有其他设备后打开 ${origin}/board，告诉我已连接的设备名。失败时说明具体原因。`,
          ].join("\n")
        : "",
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
    if (guide || remoteOnly) {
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
      // On the first visit the browser may wait for local-network permission.
      const firstVisit = !ui.lastLoadedAt && !isLocalHostOrigin;
      const hint = firstVisit ? setTimeout(() => {
        elApp.innerHTML = `<div class="wrap loading" role="status">正在连接本机助手…<br>已安装的用户请允许浏览器访问本地网络。<br><a class="link" href="/start">首次使用？查看新手指南</a></div>`;
      }, 600) : undefined;
      info = await probeHelperEndpoint(HELPER_BASE, firstVisit ? 10000 : 1500);
      clearTimeout(hint);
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
    ui.computerName = info.computer_name || ui.helperDisplayName;
    ui.syncError = info.last_error && info.mode === "github" ? "上次同步未完成，请检查网络和 GitHub 权限。" : "";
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

  function showDisconnected(reason = "", upgrade = false) {
    resetChrome();
    ui.helperConnected = false;
    ui.state = null;
    board = null;
    elApp.innerHTML = `<div class="wrap"><section class="auth-gate disconnected">
    <span class="tile">${svg("Laptop", 22)}</span><h1 class="auth-title">${upgrade ? "无法读取本机看板" : "未连接本机助手"}</h1>
    <p class="auth-sub">${esc(reason || "请确认本机助手正在运行，并允许浏览器访问本地网络。首次使用请先安装助手。")}</p>
    <div class="ctas">${upgrade
      ? upgradeButton() + command("refresh", "重新连接", "link")
      : command("refresh", "重新连接", "primary") + `<a class="link" href="${esc(getPublicBoardOrigin())}/start">首次使用？开始安装</a>`}</div>
    <div class="recovery"><a class="link" href="${DEFAULT_HELPER_BASE}/">打开本机看板</a>${command("remote", "远程只读查看", "link")}</div>
    </section></div>`;
  }

  async function load({ silent = false, skipHelperSync = false } = {}) {
    if (ui.loadingInFlight) return;
    ui.loadingInFlight = true;
    try {
      const helperInfo = await probeLocalHelper();
      if (publicRoot && !ui.lastLoadedAt && location.pathname === "/") {
        guide = !helperInfo && !remoteOnly;
        // Keep the clean homepage URL on a return from the app. Direct visits still get a shareable route.
        const returningHome = !location.search && !location.hash && document.referrer.startsWith(location.origin + "/");
        if (!returningHome) {
          history.replaceState(history.state, "", (guide ? "/start" : "/board") + location.search + location.hash);
        }
      }

      // 1. Local Helper connected -> real local/cross-device board!
      if (helperInfo) {
        const res = await fetch(`${HELPER_BASE}/board?refresh=1`, { cache: "no-store" });
        if (!res.ok) throw new Error(`本机助手返回 HTTP ${res.status}`);
        const board = await res.json();
        ui.state = board;
        ui.viewMode = board.cross_device_enabled || board.github_enabled ? "local_multi" : "local_single";
        ui.lastLoadedAt = Date.now();

        render();
        if (!skipHelperSync && board.github_enabled) {
          triggerLocalHelperLedgerSync().then((sr) => {
            if (sr?.ok === false) {
              ui.syncError = "设备状态未上传，请检查网络和 GitHub 权限。";
              if (ui.state === board) render();
            } else if (sr?.pushed || sr?.changed || (sr?.ok && ui.syncError)) {
              load({ silent: true, skipHelperSync: true });
            }
          });
        }
        return;
      }

      // 2. Browser BYO-GitHub Remote View (if user configured on this browser)
      const byo = !guide && readByoConfig();
      if (byo) {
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

          render();
          return;
        }
      }

      if (remoteOnly) {
        showDisconnected("连接自己的 GitHub 私有仓库，查看已同步的设备状态。");
        openCrossDeviceModal("remote");
        return;
      }
      // 3. Public Demo Landing Page (or optional private Vercel instance with BOARD_PASSCODE)
      const qs = new URLSearchParams({ refresh: "1" });
      if (guide) qs.set("demo", "1");
      const res = await fetch(`/api/state?${qs.toString()}`, { cache: "no-store" });
      if (res.status === 401) {
        ui.state = null;
        renderPasscodeGate();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!guide && data.is_demo) {
        showDisconnected();
        return;
      }
      ui.state = data;
      ui.viewMode = data.is_demo ? "demo" : "cloud";
      ui.lastLoadedAt = Date.now();

      render();
    } catch (err) {
      if (!guide && (!silent || !ui.state)) {
        const upgrade = ui.helperConnected && needsUpgrade(ui.helperVersion);
        showDisconnected(upgrade ? `已检测到本机助手 ${ui.helperVersion}。请复制升级指令词，发给这台 Mac 上的 Agent，升级后重新连接。` : err.message + "。请检查连接后重试。", upgrade);
      } else if (!silent || !ui.state) {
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
    resetChrome();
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
    resetChrome();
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

  function getActiveTaskDevice(data) {
    const devices = data?.devices?.length ? data.devices : data?.local_device ? [data.local_device] : [];
    if (!devices.length) return null;
    if (isSingleMachineView(data)) return data.local_device || devices[0];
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

  function buildDeviceGroups(data) {
    const local = data.local_device;
    const single = isSingleMachineView(data);
    const localApps = getDeviceApps(local);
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
      apps: getDeviceApps(dev),
    }));
  }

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

  const sorts = { category: "按类型", latest: "按最新", name: "按名称", diff: "待同步优先" };
  const filterTitles = { all: "全部技能", pending: "待同步", private: "仅本机" };
  const isDemo = () => ui.viewMode === "demo";
  const running = (a) => a.status === "ACTIVE" && !a.one_time;
  const deviceName = (group) => group.device.device.display_name || group.label;
  const here = (g) => ui.helperConnected && g.isCurrent && !isDemo();
  const clientTitle = (g, id) => (isSingleMachineView() ? "" : g.label + " · ") + getClientName(g.device, id);
  let board;
  function updateTopActions() {
    if (!ui.state) return;
    document.body.dataset.mode = isDemo() ? "welcome" : "board";
    elNavStrip.hidden = isDemo();
    elBtnOpenBoard.hidden = !isDemo();
    elBtnHelperStatus.hidden = isDemo() || !ui.helperConnected;
    if (!elBtnHelperStatus.hidden) {
      const label = ui.helperSyncing ? "同步中" : ui.helperDisplayName || "本机已连接";
      elBtnHelperStatus.innerHTML = `<span class="connected">${svg("Laptop", 20)}</span><span class="devname">${esc(label)}</span>${svg("ChevronDown", 13)}`;
    }
  }
  function navTabs() {
    const count = board.groups.reduce((n, g) => n + (g.device.automations || []).filter(running).length, 0);
    return [
      ["skills", "Layers", "Skills", board.items.length],
      ["rules", "FileText", "全局规则"],
      ["tasks", "Clock3", "定时任务", count],
    ]
      .map(
        ([id, icon, title, n]) =>
          `<button type="button" class="${ui.activeTab === id ? "on" : ""}" data-tab="${id}" aria-pressed="${ui.activeTab === id}">${svg(icon, 17)}${title}${n != null ? '<span class="count">' + n + "</span>" : ""}</button>`,
      )
      .join("");
  }
  function skillFilters(side) {
    return [
      ["all", "SquareStack", board.items.length],
      ["pending", "RefreshCw", board.pending],
      ["private", "Lock", board.localCount],
    ]
      .map(([key, icon, n]) => {
        const selected = ui.activeTab === "skills" && ui.skillFilter === key;
        const text = key === "all" && !side ? "全部" : filterTitles[key];
        return `<button type="button" class="${selected ? (side ? "sideon" : "selected") : ""}" data-filter="${key}" aria-pressed="${selected}">${side ? svg(icon) : ""}${text}<span>${n}</span></button>`;
      })
      .join("");
  }
  function sideNav() {
    return `<aside>
      <h4>工作区</h4><nav class="switch main-nav" aria-label="工作区">${navTabs()}</nav>
      <h4>技能筛选</h4>${skillFilters(true)}
      <h4>设备</h4>
      ${board.groups.map((g, i) => command("device-" + i, svg(here(g) ? "Laptop" : "Monitor") + "<b>" + esc(deviceName(g)) + "</b>" + (here(g) ? '<span class="live" aria-label="已连接"></span>' : ""), "device", deviceName(g))).join("")}
      ${ui.helperConnected ? command("cross", svg("Plus") + "添加电脑", "link") : command("home", svg("BookOpen") + "新手指南", "link")}
    </aside>`;
  }
  function footer() {
    const source = {
      demo: `本机使用免登录，支持 ${Object.keys(APP_DISPLAY).length} 款 AI 工具`,
      local_single: "单机模式 · 数据仅保存在本机",
      local_multi: "跨电脑同步 · " + (ui.state.repo?.name || "GitHub 私有库"),
      byo_github: "远程只读 · " + ui.byoRepo,
      cloud: "私有云端 · 只读",
    }[ui.viewMode];
    const link = isDemo()
      ? command("compat", "查看兼容列表" + svg("ChevronRight", 14), "link")
      : ui.helperConnected
        ? ""
        : ui.viewMode === "byo_github"
          ? command("logout", "退出远程查看", "link")
          : command("remote", "远程只读查看", "link");
    return `<footer class="foot"><span>${svg("ShieldCheck", 16)}${esc(source)}</span>${link}</footer>`;
  }
  function openCompatibility() {
    const apps = Object.entries(APP_DISPLAY).sort((a, b) => a[1].localeCompare(b[1], "en"));
    openModal(
      "兼容的 AI 工具",
      `
      <p class="compat-intro">以下 ${apps.length} 款工具都支持同步 Skills 和全局规则。</p>
      <ul class="compat">${apps.map(([id, name]) => `<li class="cluster">${logo(id)}<span>${esc(name)}</span></li>`).join("")}</ul>
      <div class="compat-extra">
        <h3>${svg("Clock3", 16)}定时任务</h3>
        <p>可查看 Antigravity、Codex、Hermes、OpenClaw 和 WorkBuddy 的任务。</p>
        <h3>${svg("Layers", 16)}Orca</h3>
        <p>Orca 共用 Claude Code、Codex 或 OpenCode 的配置，同步对应工具即可。</p>
      </div>`,
    );
  }

  function needsUpgrade(version) {
    if (typeof version !== "string" || !/^v?\d+\.\d+(?:\.\d+)?$/.test(version)) return false;
    const current = version.replace(/^v/, "").split(".").map(Number);
    const target = HELPER_RELEASE.split(".").map(Number);
    for (let i = 0; i < target.length; i++) {
      const part = current[i] ?? 0;
      if (part !== target[i]) return part < target[i];
    }
    return false;
  }
  function upgradeButton() {
    return command("upgrade", svg("Copy", 15) + '<span aria-live="polite">复制升级指令词</span>', "primary upgrade-copy");
  }
  function upgradeNotice() {
    if (!ui.helperConnected || !needsUpgrade(ui.helperVersion)) return "";
    return `<section class="upgrade" aria-label="本机助手升级">
      ${svg("ArrowDownToLine", 19)}
      <div><strong>本机助手可升级</strong> <span>${esc(ui.helperVersion)} → ${HELPER_RELEASE}</span>
        <p>把指令词发给这台 Mac 上的 Agent，例如 ${AGENT_EXAMPLES}。</p></div>
      ${upgradeButton()}
    </section>`;
  }
  const installLabel = "复制指令词，发给你的 Agent";
  function landing() {
    return `<section class="hero setup"><div class="intro"><h1>在 Mac 上同步 AI 工具</h1>
      <p>同步 Skills 和全局规则，集中查看定时任务。<br>单机免登录，跨电脑同步需要 GitHub。</p>
      <div class="ctas"><button class="primary" id="btn-hero-copy-prompt">${svg("Copy", 17)}<span aria-live="polite">${installLabel}</span></button>${command("install", "安装指南" + svg("ChevronRight", 15), "link")}</div>
      </div></section>
      ${ENV_INFO.isSafari && location.protocol === "https:" ? `<p class="guide-note">已安装助手的 Safari 用户可直接打开 <a href="http://127.0.0.1:${HELPER_PORT}" target="_blank" rel="noopener">本机看板</a>。</p>` : ""}
      <div class="demohead"><nav class="switch main-nav" aria-label="示例看板">${navTabs()}</nav>
      <span>${svg("Eye", 16)}示例数据${picker("layout", "Columns2", board.single ? "单机视图" : "多电脑视图")}</span></div>`;
  }
  function summary(title, status, attention = false) {
    if (isDemo()) return "";
    const count = board.single ? board.groups[0].apps.length + " 款工具" : board.groups.length + " 台电脑";
    const local = ui.viewMode.startsWith("local");
    const warning = ui.state.refresh_error || ui.syncError;
    if (local && warning) {
      attention = true;
      status = ui.state.refresh_error ? "远程数据可能已过期" : "上次同步未完成";
    }
    const time = fmtDate(ui.state.generated_at);
    const label = local ? time.slice(-5) + " 扫描" : time + " 更新";
    return `<div class="alt-summary"><h1>${esc(title)}</h1><div class="meta"><span class="lights ${attention ? "attention" : ""}">${svg(attention ? "CircleAlert" : "CircleCheck", 16)}${esc(status)}</span><span>·</span>${count}<span>·</span><span title="${esc(time)}">${esc(label)}</span>${command("refresh", svg("RefreshCw", 14), "round refresh", "刷新看板")}</div></div>${upgradeNotice()}`;
  }
  function targets(list) {
    return list
      .map(
        ({ id, title, cell }) =>
          `<div class="target"><span class="cluster">${logo(id)}${esc(title)}</span>${cell}</div>`,
      )
      .join("");
  }
  function makeBoard(data) {
    const groups = buildDeviceGroups(data);
    const single = isSingleMachineView(data);
    const current = groups.find((g) => g.isCurrent) || groups[0];
    const unified =
      data.cross_device_diff?.unified_skills || (data.local_device?.skills || []).map((local) => ({ ...local, local }));
    const items = [];
    for (const u of unified) {
      const localOnly = isLocalOnlySkill(u);
      const byDevice = u.by_device || {};
      const local = u.local || byDevice[groups[0].id];
      if (single && !local) continue;
      const baseline = single
        ? { sha: local.content_sha_short || u.canonical_sha_short, at: local.mtime || u.canonical_at }
        : {
            sha: u.canonical_sha_short || u.origin_sha_short || local?.content_sha_short,
            at: u.canonical_at || pickLatestIso([u.origin_at, ...Object.values(byDevice).map((d) => d?.mtime)]),
          };
      const cells = [];
      let issue = u.pending_delete ? "GitHub 已删除 · 本机仍保留" : "";
      function gap(title, label, action, id, note) {
        issue ||= title + " · " + label;
        return gapMark(label, "skill", u.name, action, id, note);
      }
      for (const g of groups) {
        const ds = g.isLocal ? local : byDevice[g.id];
        const align = g.isCurrent && ds ? "align_local" : null;
        const pull = !single && !localOnly && g.isCurrent && u.github_synced && canHelperAct("pull") ? "pull" : null;
        const matches = isDeviceSkillAligned(ds, baseline);
        for (const [i, id] of g.apps.entries()) {
          const title = clientTitle(g, id);
          const m = ds?.mounts?.[id];
          let cell;
          if (u.pending_delete && (!ds || !m || m === "missing")) cell = dashMark("本机或远程未安装");
          else if (localOnly && !g.isLocal) cell = dashMark("仅本机保留");
          else if (!ds || ds.installed === false) cell = gap(title, "未安装", pull || align, id);
          else if (m === "not_installed") cell = dashMark("工具未安装");
          else if (!m || m === "missing") cell = gap(title, "未安装", (!matches && pull) || align, id);
          else if (m === "outdated")
            cell = gap(title, "旧版", (!matches && pull) || align, id, fmtDate(ds.mount_versions?.[id]?.mtime));
          else if (!single && !localOnly && !matches) cell = gap(title, "旧版", pull, id, fmtDate(ds.mtime));
          else if (["symlink_ok", "synced_copy", "config_dir_mount", "local_only_ok"].includes(m)) cell = checkMark();
          else cell = gap(title, "待检查", null, id);
          cells.push({ id, title, cell, split: g !== groups[0] && i === 0 });
        }
      }
      const currentCopy = current.isLocal ? local : byDevice[current.id];
      const canPush =
        !single &&
        !localOnly &&
        !u.github_synced &&
        !u.pending_delete &&
        canHelperAct("push") &&
        isDeviceSkillAligned(currentCopy, baseline);
      if (!single) {
        const cell = u.pending_delete
          ? gap("GitHub", "同步删除", "accept_delete")
          : localOnly
            ? dashMark(u.sensitivity?.reason_summary || "仅本机保留，不上传 GitHub")
            : u.github_synced
              ? checkMark()
              : gap("GitHub", "未上传", canPush ? "push" : null);
        cells.push({ id: "github", title: "GitHub 私有库", cell, split: true });
      }
      items.push({
        u,
        localOnly,
        cells,
        issue,
        canPush,
        latestAt: baseline.at,
        catKey: localOnly ? "local_only" : u.category || "workflow",
        catLabel: localOnly ? "仅本机保留" : u.category_label || "工作流与效率",
      });
    }
    return {
      groups,
      single,
      items,
      pending: items.filter((i) => i.issue).length,
      localCount: items.filter((i) => i.localOnly).length,
      categories: [...new Set(items.map((i) => i.catLabel))],
    };
  }

  function deletedNotice(records) {
    if (!records?.length || !canHelperAct("restore")) return "";
    const pending = records.filter((r) => r.pending).length;
    const message = pending ? `GitHub 已删除 ${pending} 项技能，本机仍保留` : `已删除 ${records.length} 项技能`;
    return `<div class="removed-notice">
       <span>${svg("History", 16)}${esc(message)}</span>
       ${command("deleted", (pending ? "查看待处理" : "查看和恢复") + svg("ChevronRight", 14), "link")}
    </div>`;
  }

  function openDeletedSkills() {
    const records = [...(ui.state?.deleted_skills || [])].sort((a, b) => Number(b.pending) - Number(a.pending));
    const rows = records
      .map((record) => {
        const device = board.groups.find((g) => g.id === record.device_id);
        const meta = [device ? deviceName(device) : "", fmtDate(record.deleted_at)].filter(Boolean).join(" · ");
        const action = record.pending ? "accept_delete" : "restore";
        const text = record.pending ? "同步删除" : "恢复";
        const button =
          record.pending || record.recoverable
            ? `<button class="link ${record.pending ? "destructive" : ""}" data-sync-kind="skill" data-sync-action="${action}" data-sync-id="${esc(record.name)}">${text}</button>`
            : '<span class="sub">历史版本不可用</span>';
        return `<li><div><strong>${esc(record.name)}</strong>
        <p class="sub">${esc(meta)}${record.pending ? " · 本机仍保留" : ""}</p></div>${button}</li>`;
      })
      .join("");
    openModal(
      "已删除的技能",
      `<p class="compat-intro">其他电脑上的文件会保留到你确认删除。只要 GitHub 仍有删除前的版本，就能恢复到本机和仓库。</p><ul class="removed-list">${rows}</ul>`,
    );
  }

  function renderSkillsExhibit(data) {
    const count = board.pending;
    const status = !board.items.length ? "暂未发现技能" : count ? count + " 项待同步" : "已全部同步";
    const push = board.items.some((i) => i.canPush)
      ? '<button class="link push-all" data-sync-action="push" data-sync-kind="bundle" data-sync-id="all-local">全部上传至 GitHub</button>'
      : "";
    const orca = data.local_device?.meta?.orca_detected
      ? '<p class="guide-note">Orca 复用 Claude Code、Codex 或 OpenCode 的技能和规则目录。对齐对应工具后，Orca 会自动生效。</p>'
      : "";
    return (
      summary(filterTitles[ui.skillFilter], status, count > 0 || !board.items.length) +
      deletedNotice(data.deleted_skills) +
      `<section class="panel skills">
     <div class="tools">
       <div class="bhead">${picker("category", "ListFilter", ui.category || "全部分类")}</div>
       <div class="filters">${skillFilters(false)}</div>
       <div class="searchsort">
         <label class="search">${svg("Search", 16)}<input id="find" aria-label="搜索 Skills" type="search" autocomplete="off" placeholder="搜索 Skills" value="${esc(ui.query)}"><kbd ${ui.query ? "hidden" : ""}>/</kbd></label>
         ${picker("sort", "ArrowUpDown", sorts[ui.skillSort])}
       </div>
     </div>
     <div id="matrix">${skillRows()}</div></section>${push}${orca}`
    );
  }
  function skillRows() {
    const q = ui.query.trim().toLowerCase();
    const items = board.items.filter(
      (i) =>
        (!ui.category || i.catLabel === ui.category) &&
        (ui.skillFilter === "pending" ? i.issue : ui.skillFilter === "private" ? i.localOnly : true) &&
        [i.u.name, i.u.description, i.catLabel].join(" ").toLowerCase().includes(q),
    );
    if (!items.length) {
      if (!board.items.length && ui.state.deleted_skills?.length) return '<div class="empty">暂无其他技能</div>';
      const msg = !board.items.length
        ? "暂未扫描到自定义技能"
        : q || ui.category
          ? "没有找到匹配的技能"
          : ui.skillFilter === "private"
            ? "没有仅本机保留的技能"
            : "当前没有待同步的技能";
      return `<div class="empty">${svg("Search", 30)}<h3>${msg}</h3>${board.items.length ? command("reset", "查看全部", "link") : "将技能放进 AI 工具的 skills 目录，刷新后即可查看。"}</div>`;
    }
    const order = { visual: 0, writing: 1, engineering: 2, workflow: 3, local_only: 9 };
    items.sort((a, b) => {
      const name = a.u.name.localeCompare(b.u.name);
      const latest = isoMs(b.latestAt) - isoMs(a.latestAt) || name;
      if (ui.skillSort === "name") return name;
      if (ui.skillSort === "latest") return latest;
      if (ui.skillSort === "diff") return Number(!!b.issue) - Number(!!a.issue) || latest;
      return (order[a.catKey] ?? 5) - (order[b.catKey] ?? 5) || latest;
    });
    const { groups, single } = board;
    const count = items[0].cells.length;
    const cat = single && !isDemo() && count <= 4;
    const dense = !single || count > 4;
    const tier = single
      ? ""
      : `<tr class="group"><th colspan="2"></th>${groups.map((g, i) => `<th class="${i ? "split" : ""}" colspan="${g.apps.length}">${esc(g.label)}${here(g) ? " · 本机" : ""}</th>`).join("")}<th class="split">私有库</th><th></th></tr>`;
    const headers = items[0].cells
      .map(
        (c) =>
          `<th scope="col" class="client ${c.split ? "split" : ""}"><span title="${esc(c.title)}">${logo(c.id)}<b>${esc(c.id === "github" ? "GitHub" : c.title.split(" · ").pop())}</b></span></th>`,
      )
      .join("");
    const rows = items
      .map(({ u, latestAt, catLabel, localOnly, cells, issue }) => {
        const reason = u.sensitivity?.reason_summary || "仅本机保留，不上传 GitHub";
        const tag = localOnly
          ? `<span class="private" title="${esc(reason)}">${svg("LockKeyhole", 13)}${u.sensitivity?.auto_detected ? "自动保护" : ""}</span>`
          : "";
        const desc = u.description || catLabel;
        const ver = fmtDateHtml(latestAt);
        return `<tr data-detail-kind="skill" data-detail-id="${esc(u.name)}">
        <td class="first"><button type="button" class="lead">${tile(skillIcon(u))}
          <span class="labels"><strong>${esc(u.name)}${tag}</strong>
            <span class="desc" title="${esc(desc)}">${esc(desc)}</span>
            <span class="mmeta">${ver}${issue ? '<span class="mwarn">' + esc(issue) + "</span>" : ""}</span>
          </span><span class="mstate">${issue ? "" : checkMark()}${svg("ChevronRight", 17)}</span></button></td>
        ${cat ? `<td class="cat">${esc(catLabel)}</td>` : ""}<td class="ver">${ver}</td>
        ${cells.map((c) => `<td class="status ${c.split ? "split" : ""}">${c.cell}</td>`).join("")}
        <td class="end">${svg("ChevronRight", 16)}</td></tr>`;
      })
      .join("");
    const toolWidth = count < 7 ? 106 : count === 7 ? 95 : 88;
    return `<table class="matrix ${dense ? "multi" : ""}" style="--tool-width:${toolWidth}px;--min:${dense ? 395 + count * toolWidth : 330 + count * 100}px" aria-label="技能同步状态">
      ${dense ? `<colgroup><col><col class="version-col"><col span="${count}" class="app-col"><col class="end-col"></colgroup>` : ""}
      <thead>${tier}<tr class="${single ? "tier-single" : "tier-multi"}"><th class="first" scope="col">技能名称</th>${cat ? '<th class="cat">分类</th>' : ""}<th class="ver">最新版本</th>${headers}<th class="end"></th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function renderRulesExhibit(data) {
    const { single, groups } = board;
    const rules = data.local_device.rules || {};
    const src = rules.canonical_source || {};
    const baseline = data.cross_device_diff?.rules_baseline || {
      canonical_sha_short: src.sha256_short,
      canonical_at: src.mtime,
      in_origin_main: src.in_git_repo,
    };
    const ghSynced = Boolean(baseline.in_origin_main) && baseline.canonical_source !== "device_ahead";
    const cells = [];
    let gaps = 0;
    for (const g of groups) {
      const devSrc = g.device.rules?.canonical_source || {};
      const outdated =
        !single &&
        baseline.canonical_sha_short &&
        devSrc.sha256_short &&
        devSrc.sha256_short !== baseline.canonical_sha_short;
      for (const id of g.apps) {
        const state = g.device.clients?.find((c) => c.id === id)?.rules_status || "missing";
        let cell;
        if (state === "not_supported") cell = dashMark("该工具不支持同步全局规则");
        else if (!outdated && ["synced", "source_synced"].includes(state)) cell = checkMark();
        else {
          gaps++;
          const pull = !single && ghSynced && canHelperAct("pull");
          const action =
            !outdated && devSrc.sha256_short && canHelperAct("align_local") ? "align_local" : pull ? "pull" : null;
          cell = gapMark(
            outdated ? "旧版" : state === "missing" ? "未配置" : "有差异",
            "rule",
            "global-rules",
            g.isCurrent ? action : null,
            outdated ? "" : id,
            outdated ? fmtDate(devSrc.mtime) : "",
          );
        }
        cells.push({ id, title: clientTitle(g, id), cell });
      }
    }
    if (!single) {
      if (!ghSynced) gaps++;
      cells.push({
        id: "github",
        title: "GitHub 私有库",
        cell: ghSynced ? checkMark() : gapMark("未上传", "rule", "global-rules", "push"),
      });
    }
    const missing = !(src.sha256_short || baseline.canonical_sha_short);
    const status = missing ? "未检测到规则文件" : gaps ? gaps + " 处待同步" : "已全部同步";
    const digest = rules.digest || [];
    const groupsHtml = digest
      .map(
        (
          group,
          i,
        ) => `<div class="rulegroup"><div class="cluster">${tile(["MessageSquare", "ShieldCheck", "ListChecks"][i] || "FileText")}<h3>${esc(group.topic)}</h3></div>
      <ul>${group.items.map((t) => "<li>" + esc(t).replace(/\x60([^\x60]+)\x60/g, "<code>$1</code>") + "</li>").join("")}</ul></div>`,
      )
      .join("");
    const align =
      single && gaps && canHelperAct("align_local") && src.sha256_short
        ? '<button class="link" data-sync-action="align_local" data-sync-kind="rule" data-sync-id="global-rules">预览全部对齐</button>'
        : "";
    return (
      summary("全局规则", status, missing || gaps > 0) +
      `<section class="panel rules-panel"><div class="subhead"><h2>工具同步状态</h2>
      <button class="link" data-detail-kind="rule" data-detail-id="global-rules">${svg("BookOpen", 16)}查看全文</button></div>
      <div class="clients ${cells.length === 4 ? "four" : ""}">${targets(cells)}</div>
      <div class="digest"><div class="subhead"><h2>全局协作规则</h2>${align}</div>
      <p>${missing ? "未检测到全局规则文件。" : "只更新公共规则，保留每款工具的专属设置。"}${baseline.canonical_at ? " 更新于 " + esc(fmtDate(baseline.canonical_at)) : ""}</p>
      ${groupsHtml || "<p>暂无规则摘要</p>"}</div></section>`
    );
  }

  function renderTasksExhibit(data) {
    const dev = getActiveTaskDevice(data);
    const all = dev?.automations || [];
    const active = all.filter(running);
    const list = [...(ui.showAllTasks ? all : active)].sort(
      (a, b) =>
        String(a.agent_label || a.agent).localeCompare(String(b.agent_label || b.agent)) ||
        Number(b.status === "ACTIVE") - Number(a.status === "ACTIVE") ||
        String(a.short_name || a.name).localeCompare(String(b.short_name || b.name)),
    );
    const select =
      board.groups.length > 1
        ? picker("task-device", "Laptop", dev.device.short_label || dev.device.display_name)
        : '<span class="sub">定时任务仅供查看</span>';
    const rows = list
      .map((a) => {
        const enabled = a.status === "ACTIVE";
        const state = a.one_time ? "一次性" : enabled ? "已启用" : "已暂停";
        const title = a.agent_label || APP_DISPLAY[a.agent] || a.agent || "自动化";
        const when = esc(a.schedule_human || "—");
        return `<tr data-detail-kind="task" data-detail-id="${esc(a.id)}">
        <td class="first"><button class="lead" type="button"><span class="appbox" title="${esc(title)}">${logo(a.agent)}</span>
        <span class="labels"><strong>${esc(a.short_name || a.name)}</strong><span class="desc" title="${esc(a.short_desc)}">${esc(a.short_desc)}</span>
        <span class="mmeta">${esc(title)} · ${when} · ${state}</span></span><span class="mstate">${svg("ChevronRight", 17)}</span></button></td>
        <td class="runner">${esc(title)}</td><td class="schedule">${when}</td><td class="ver">${fmtDateHtml(a.last_run_at)}</td>
        <td class="enabled"><span class="flag ${enabled ? "" : "off"}">${state}</span></td>
        ${board.single ? "" : '<td class="hub">' + (a.syncs_github ? checkMark() : dashMark()) + "</td>"}<td class="end">${svg("ChevronRight", 16)}</td></tr>`;
      })
      .join("");
    return (
      summary("定时任务", active.length + " 个已启用") +
      `<section class="panel tasks">
      <div class="tools"><div class="filters">${command("active", "已启用 <span>" + active.length + "</span>", !ui.showAllTasks ? "selected" : "")}${command("all", "全部 <span>" + all.length + "</span>", ui.showAllTasks ? "selected" : "")}</div>${select}</div>
      ${rows ? `<table aria-label="定时任务"><thead><tr><th class="first">任务名称</th><th class="runner">执行工具</th><th class="schedule">运行时间</th><th class="ver">上次运行</th><th class="enabled">状态</th>${board.single ? "" : '<th class="hub">推送 GitHub</th>'}<th class="end"></th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="empty">没有符合条件的定时任务</div>'}</section>`
    );
  }

  function renderMarkdownLite(md) {
    const lines = String(md || "").split("\n");
    const out = [];
    let inList = false;
    let inCode = false;
    let codeBuf = [];
    const inlineFmt = (s) =>
      esc(s)
        .replace(/\[([^\]\n]+)\]\(([^)\n]*)\)/g, "<code>$1</code>")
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
      if (/^(-{3,}|_{3,}|\*{3,})\s*$/.test(line)) {
        closeList();
        out.push("<hr>");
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

  // A later dialog must never receive the result of an earlier request.
  let dialogVersion = 0;
  function openModal(title, html, detail = false) {
    closeMenu();
    elModal.classList.toggle("detail", detail);
    elModalTitle.textContent = title;
    document.getElementById("modal-icon").hidden = true;
    elModalBody.innerHTML = html;
    elModalBody.scrollTop = 0;
    if (!elModal.open) elModal.showModal();
    return ++dialogVersion;
  }
  function closeModal() {
    dialogVersion++;
    elModal.close();
    elModalBody.replaceChildren();
  }
  async function openDetailModal(kind, id) {
    const version = openModal(id, '<div class="loading">正在读取详情…</div>', true);
    try {
      let detail;
      if (ui.viewMode === "byo_github") {
        detail = ui.byoDetails[kind + ":" + id];
      } else {
        const base = ui.helperConnected && !isDemo() ? HELPER_BASE + "/detail" : "/api/detail";
        const response = await fetch(base + "?" + new URLSearchParams({ kind, id }), { cache: "no-store" });
        if (response.ok) detail = (await response.json()).detail;
      }
      if (version !== dialogVersion) return;
      if (!detail) throw new Error("未找到详情内容");
      const item = kind === "skill" ? board.items.find((i) => i.u.name === id) : null;
      const icon = document.getElementById("modal-icon");
      icon.hidden = false;
      icon.innerHTML = tile(item ? skillIcon(item.u) : kind === "rule" ? "FileText" : "Clock3");
      elModalTitle.textContent = detail.title || id;
      const localOnly = isLocalOnlySkill(detail) || !!item?.localOnly;
      const reason = detail.sensitivity?.reason_summary || item?.u.sensitivity?.reason_summary;
      const scope = localOnly ? "仅本机保留" : "允许跨电脑同步";
      const toggle = canHelperAct("scope_toggle")
        ? `<button id="btn-toggle-scope" class="link" type="button" data-next-scope="${localOnly ? "shared" : "local_only"}">${scope}${svg("ChevronsUpDown", 14)}</button>`
        : esc(scope);
      const canDelete = item && !localOnly && item.u.local && item.u.origin_sha_short && canHelperAct("delete");
      const setting = !item
        ? ""
        : `<div class="setting">
        <div class="targets">${targets(item.cells)}</div>
        <div class="scope"><span class="cluster">${svg(localOnly ? "LockKeyhole" : "Cloud")}同步范围</span>${toggle}</div>
        ${localOnly ? `<p class="scope-reason">${esc(reason || "只在本机的工具间同步，不上传到 GitHub。")}</p>` : ""}
        ${canDelete ? `<div class="scope"><span class="sub">删除将同步至 GitHub，其他电脑需手动确认。</span><button class="link destructive" data-sync-kind="skill" data-sync-action="delete" data-sync-id="${esc(id)}">删除技能</button></div>` : ""}
      </div>`;
      const raw = String(detail.markdown || "");
      const reading = kind === "skill" ? raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "") : raw;
      const files =
        detail.files?.length > 1
          ? `<details class="detail-files"><summary>包含 ${esc(detail.file_count || detail.files.length)} 个文件</summary><ul>${detail.files.map((f) => "<li>" + esc(f) + "</li>").join("")}</ul></details>`
          : "";
      elModalBody.innerHTML = `<div class="detail-intro"><p>${esc(detail.subtitle)}</p>
        <div class="sub">${[isDemo() ? "示例数据" : "", item?.catLabel, detail.updated_at ? "更新于 " + fmtDate(detail.updated_at) : ""].filter(Boolean).map(esc).join(" · ")}</div></div>
        ${setting}
        ${
          raw
            ? `<div class="tabs"><div class="switch small">
          <button type="button" data-doc="read" class="on" aria-pressed="true">阅读</button><button type="button" data-doc="raw" aria-pressed="false">原文</button></div>
          <button type="button" id="copy-doc" class="link">${svg("Copy", 15)}复制原文</button></div>
          <article class="prose">${renderMarkdownLite(reading || raw)}</article><pre class="raw" hidden>${esc(raw)}</pre>`
            : ""
        }${files}`;
      elModalBody.querySelectorAll("[data-doc]").forEach(
        (button) =>
          (button.onclick = () => {
            const source = button.dataset.doc === "raw";
            elModalBody.querySelector(".prose").hidden = source;
            elModalBody.querySelector(".raw").hidden = !source;
            elModalBody.querySelectorAll("[data-doc]").forEach((b) => {
              b.classList.toggle("on", button === b);
              b.setAttribute("aria-pressed", String(b === button));
            });
            elModalBody.scrollTop = 0;
          }),
      );
      wireCopyBtn("copy-doc", raw);
      document.getElementById("btn-toggle-scope")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        const nextScope = btn.dataset.nextScope;
        const question =
          nextScope === "shared"
            ? "允许这项技能参与跨电脑同步？请先确认内容可以共享。"
            : "将这项技能设为仅本机保留？已上传的副本会保留。";
        if (!window.confirm(question)) return;
        btn.disabled = true;
        btn.textContent = "保存中…";
        try {
          const r = await fetch(HELPER_BASE + "/config/skill-scope", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Agent-Sync-Confirm": "1",
              "X-Agent-Sync-Token": ui.helperToken || "",
            },
            body: JSON.stringify({ skill: id, scope: nextScope }),
          });
          const out = await r.json().catch(() => ({}));
          if (!r.ok || !out.ok) throw new Error(out.error || "HTTP " + r.status);
          await load({ silent: true, skipHelperSync: true });
          if (version === dialogVersion) closeModal();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = "切换失败：" + err.message;
        }
      });
    } catch (err) {
      if (version === dialogVersion)
        elModalBody.innerHTML = `<div class="loading">无法读取详情：${esc(err.message)}</div>`;
    }
  }
  function editDeviceName() {
    if (!ui.helperConnected) return;
    if (!canHelperAct("rename_device")) {
      openModal(
        "升级后可修改设备名称",
        `<p class="auth-sub">把升级指令词发给这台 Mac 上的 Agent。升级会保留现有设备和仓库连接。</p><div class="plan-actions">${upgradeButton()}</div>`,
      );
      return;
    }
    const version = openModal(
      "修改本机名称",
      `<form id="device-name-form">
      <label class="fb-label" for="device-name">设备名称</label>
      <input class="auth-input" id="device-name" required maxlength="40" autocomplete="off" value="${esc(ui.helperDisplayName)}">
      <p class="guide-note">仅改变 Agent Sync 中的显示名称。${ui.state.github_enabled ? "同步后，其他电脑也会显示新名称。" : ""}</p>
      <div role="status" class="plan-msg" hidden></div>
      <div class="plan-actions"><button class="link" id="default-name" type="button">恢复电脑名</button>
      <button class="primary" type="submit">保存</button></div></form>`,
    );
    const form = document.getElementById("device-name-form"),
      field = form.querySelector("input");
    const msg = form.querySelector('[role="status"]'),
      submit = form.querySelector("[type=submit]");
    let reset = false;
    field.focus();
    field.select();
    form.querySelector("#default-name").onclick = () => {
      reset = true;
      field.value = ui.computerName;
      msg.textContent = "保存后将跟随这台 Mac 的电脑名。";
      msg.classList.add("is-ok");
      msg.hidden = false;
    };
    field.oninput = () => {
      reset = false;
      msg.hidden = true;
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      submit.disabled = true;
      msg.hidden = true;
      try {
        const response = await fetch(HELPER_BASE + "/config/device", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Agent-Sync-Token": ui.helperToken,
            "X-Agent-Sync-Confirm": "1",
          },
          body: JSON.stringify({ display_name: field.value.trim(), use_computer_name: reset }),
        });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.error || "保存失败，请重试。");
        ui.helperDisplayName = result.display_name;
        updateTopActions();
        if (ui.helperMode === "github") {
          submit.textContent = "同步中…";
          const synced = await triggerLocalHelperLedgerSync({ force: true });
          if (!synced.ok) throw new Error("名称已保存在本机。其他电脑将在下次成功同步后更新。");
        }
        if (version === dialogVersion) closeModal();
      } catch (err) {
        msg.textContent = err.message;
        msg.classList.remove("is-ok");
        msg.hidden = false;
        submit.disabled = false;
        submit.textContent = "保存";
      } finally {
        await load({ silent: true, skipHelperSync: true });
      }
    };
  }
  function openDevice(index) {
    const g = board.groups[index] || board.groups[0];
    const label = here(g) ? "本机已连接" : isDemo() ? "示例设备" : "远程设备";
    openModal(
      deviceName(g),
      `<p class="sub">${label} · ${g.apps.length} 款工具${here(g) && ui.helperVersion ? " · 助手 " + esc(ui.helperVersion) : ""}</p>
     <div class="device-apps">${g.apps.map((id) => `<span class="cluster">${logo(id)}${esc(getClientName(g.device, id))}</span>`).join("")}</div>
     <div class="plan-actions">${here(g) ? command("rename", "修改本机名称", "secondary") : ""}${command("tasks-" + index, "查看定时任务", "primary")}</div>`,
    );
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
      delete: "删除技能",
      accept_delete: "同步删除",
      restore: "恢复技能",
    };
    const version = openModal(titleMap[action] || "确认同步", '<div class="loading">正在生成改动预览…</div>');
    try {
      const qs = new URLSearchParams({ action, kind, id });
      if (clientId) qs.set("client", clientId);
      const res = await fetch(`${HELPER_BASE}/action-plan?${qs.toString()}`, { cache: "no-store" });
      const payload = await res.json().catch(() => ({}));
      if (version !== dialogVersion) return;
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
            ${plan.read_only_plan ? "" : `<button id="btn-plan-confirm" class="btn-navy ${["delete", "accept_delete"].includes(action) ? "confirm-delete" : ""}" type="button">${esc(plan.action_label)}</button>`}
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
              body: JSON.stringify({
                action,
                kind,
                id,
                target_client: clientId || null,
                revision: plan.revision,
                confirmed: true,
              }),
            });
            const out = await r.json().catch(() => ({}));
            if (!r.ok || !out.ok) throw new Error(out.error || `HTTP ${r.status}`);
            if (out.ledger?.ok === false) {
              elMsg.textContent = "文件已更新，但设备状态未上传。请检查 GitHub 连接后刷新。";
              elMsg.hidden = false;
              await load({ silent: true, skipHelperSync: true });
              return;
            }
            elMsg.textContent = out.message || "同步完成";
            elMsg.classList.add("is-ok");
            elMsg.hidden = false;
            await load({ silent: true, skipHelperSync: true });
            setTimeout(() => {
              if (version === dialogVersion) closeModal();
            }, 900);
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
      if (version !== dialogVersion) return;
      elModalBody.innerHTML = `<div class="loading">无法生成预览：${esc(err.message)}</div>`;
    }
  }

  async function copyAgentPrompt(button, upgrade = false) {
    const prompts = buildDefaultPrompts();
    const text = upgrade ? prompts.upgrade : prompts.install_single;
    try {
      await navigator.clipboard.writeText(text);
      const label = button.querySelector("span") || button;
      const original = label.textContent;
      if (original.startsWith("已复制")) return;
      label.textContent = upgrade ? "已复制，发给 Agent" : "已复制，粘贴给你的 Agent";
      trackEvent(upgrade ? "copy_upgrade_prompt" : "copy_install_prompt", { os: ENV_INFO.os });
      setTimeout(() => (label.textContent = original), 2800);
    } catch {
      openModal(upgrade ? "复制升级指令词" : "复制安装指令词",
        `<p class="auth-sub">浏览器未允许自动复制。请手动复制以下内容，发给这台 Mac 上的 Agent。</p><pre class="prompt-pre">${esc(text)}</pre>`);
      const range = document.createRange();
      range.selectNodeContents(elModalBody.querySelector("pre"));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
    }
  }

  function wireCopyBtn(btnId, text, eventName) {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        const old = Array.from(btn.childNodes);
        btn.textContent = "已复制";
        if (eventName) trackEvent(eventName, { os: ENV_INFO.os, browser: ENV_INFO.browser });
        setTimeout(() => {
          btn.replaceChildren(...old);
        }, 1500);
      } catch {
        btn.textContent = "请手动选中复制";
      }
    });
  }

  function openOnboardModal(initialTab = "prompt") {
    const prompts = buildDefaultPrompts();
    const origin = getPublicBoardOrigin();
    const cmdLine = `curl -fsSL ${origin}/install/install.py | python3 - --base-url ${origin}`;
    const uninstallCmd = prompts.uninstall_command || "python3 ~/.agent-sync/bin/uninstall_helper.py";

    function renderTab(tab) {
      if (tab === "prompt") {
        return `
          <div class="modal-meta">
            <div><strong>发给哪个 Agent？</strong><p>在这台 Mac 上打开能执行终端命令的 Agent，例如 ${AGENT_EXAMPLES}。把指令词粘贴到对话框并发送。</p></div>
            <button id="btn-copy-install" class="btn-navy" type="button">复制指令词</button>
          </div>
          <details><summary>查看完整安装指令词</summary><pre class="prompt-pre">${esc(prompts.install_single)}</pre></details>
          <div class="guide-note">
            安装完成后，打开「我的看板」并允许浏览器访问本地网络。如果没有合适的 Agent 或启动权限受限，请切到「终端命令与卸载」，在 Mac 的「终端」执行安装命令。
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
          ${command("compat", "查看兼容列表" + svg("ChevronRight", 14), "link")}
        </div>
      `;
    }

    openModal("安装指南", "");
    function mount(tab) {
      elModalBody.innerHTML = `
        <div class="modal-tabs">
          <button class="modal-tab ${tab === "prompt" ? "active" : ""}" type="button" data-otab="prompt">安装指令词</button>
          <button class="modal-tab ${tab === "manual" ? "active" : ""}" type="button" data-otab="manual">终端命令与卸载</button>
        </div>
        ${renderTab(tab)}
      `;
      elModalBody
        .querySelectorAll("[data-otab]")
        .forEach((b) => b.addEventListener("click", () => mount(b.getAttribute("data-otab"))));
      const copy = document.getElementById("btn-copy-install");
      if (copy) copy.onclick = () => copyAgentPrompt(copy);
      wireCopyBtn("btn-copy-cmd", cmdLine, "copy_install_cmd");
    }
    mount(initialTab);
  }

  function openCrossDeviceModal(defaultTab = "computer") {
    trackEvent("open_cross_device_guide", { from_mode: ui.viewMode });
    const repoName = ui.state?.github_enabled ? ui.state.repo?.name : null;
    if (defaultTab === "computer") {
      if (!ui.helperConnected) return;
      if (ui.state.github_enabled && !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repoName || "")) {
        openModal("添加电脑", '<p class="auth-sub">未识别到已连接的 GitHub 仓库。请先在本机核对仓库地址。</p>');
        return;
      }
      const prompts = buildDefaultPrompts(repoName);
      const prompt = repoName ? prompts.join_second_device : prompts.enable_cross_device;
      const stage = repoName ? "在另一台 Mac 上使用" : "先在这台 Mac 上开启";
      openModal(
        repoName ? "添加电脑" : "开启跨电脑同步",
        `
        <div class="github-note">
          <span>${logo("github")}</span>
          <div><h3>${repoName ? "请登录同一个 GitHub 账号" : "跨电脑同步需要连接 GitHub"}</h3>
          <p>${repoName ? "新电脑将接入你的私有仓库 <strong>" + esc(repoName) + "</strong>。请使用 " + esc(repoName.split("/")[0]) + " 登录。" : "每台 Mac 都要登录同一个 GitHub 账号。AI 会识别用户名，创建或复用你的私有仓库。单机使用无需 GitHub。"}</p></div>
        </div>
        <div class="modal-meta"><div><strong>${stage}</strong><p>${repoName ? "把提示词发给新电脑上的 AI，按提示在浏览器授权。" : "把提示词发给本机 AI，授权后再点「添加电脑」。"}</p></div>
        <button id="btn-copy-cross" class="btn-navy" type="button">${svg("Copy", 16)}复制提示词</button></div>
        <pre class="prompt-pre">${esc(prompt)}</pre>
        <p class="guide-note">设备名、工具、可共享技能的名称和说明、任务概况与版本状态会写入你的 GitHub 私有仓库。技能文件和全局规则由你确认同步。移除已同步的技能会更新 GitHub，其他电脑需手动确认删除。「仅本机」技能留在本机。</p>
      `,
      );
      wireCopyBtn("btn-copy-cross", prompt, "copy_cross_device_prompt");
      return;
    }
    const savedByo = readByoConfig();
    openModal(
      "远程只读查看",
      `
          <p class="auth-sub" style="margin-top:0">适合在手机或未安装助手的电脑上查看上次同步的状态。浏览器直接读取 GitHub，无法修改设备文件。</p>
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
        `,
    );
    document.getElementById("btn-byo-remove")?.addEventListener("click", () => {
      writeStorage(LS_BYO_KEY, null);
      if (remoteOnly) return location.assign(isLocalHostOrigin ? "/" : "/board");
      ui.byoUnlockedToken = null;
      closeModal();
      load();
    });

    document.getElementById("byo-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const repo = (document.getElementById("byo-repo")?.value || "")
        .trim()
        .replace(/^https:\/\/github\.com\//, "")
        .replace(/\.git$/, "");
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
        ui.byoUnlockedToken = token;
        ui.viewMode = "byo_github";
        closeModal();
        if (!remoteOnly) location.assign(isLocalHostOrigin ? "/?remote=1" : "/board?remote=1");
        else await load();
      } catch (err) {
        msgEl.textContent = err.message;
        msgEl.hidden = false;
        submitBtn.disabled = false;
        submitBtn.textContent = "直连 GitHub 查看";
      }
    });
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
                      c.label,
                    )}</button>`,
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
      `,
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
    if (!ui.state) return;
    const find = document.getElementById("find");
    const selection = find && document.activeElement === find ? [find.selectionStart, find.selectionEnd] : null;
    closeMenu();
    board = makeBoard(ui.state);
    if (!board.categories.includes(ui.category)) ui.category = "";
    updateTopActions();
    elNavStrip.innerHTML = isDemo() ? "" : navTabs();
    const content =
      ui.activeTab === "skills"
        ? renderSkillsExhibit(ui.state)
        : ui.activeTab === "rules"
          ? renderRulesExhibit(ui.state)
          : renderTasksExhibit(ui.state);
    elApp.innerHTML = `<div class="wrap shell">${isDemo() ? "" : sideNav()}<div class="workspace">${isDemo() ? landing() : ""}${content}${footer()}</div></div>`;
    const input = document.getElementById("find");
    if (input) {
      input.oninput = () => {
        ui.query = input.value;
        elApp.querySelector(".search kbd").hidden = !!ui.query;
        document.getElementById("matrix").innerHTML = skillRows();
      };
      if (selection) {
        input.focus({ preventScroll: true });
        input.setSelectionRange(...selection);
      }
    }
    const prompt = document.getElementById("btn-hero-copy-prompt");
    if (prompt) prompt.onclick = () => copyAgentPrompt(prompt);
  }
  function optionsFor(key) {
    if (key === "category")
      return ["", ...board.categories].map((cat, i) => [
        "cat-" + i,
        "ListFilter",
        cat || "全部分类",
        ui.category === cat,
      ]);
    if (key === "sort")
      return Object.entries(sorts).map(([id, label], i) => [
        "sort-" + id,
        ["Layers", "History", "AlignLeft", "ListFilter"][i],
        label,
        ui.skillSort === id,
      ]);
    if (key === "layout")
      return [
        ["single", "Laptop", "单机视图", board.single],
        ["multi", "Columns2", "多电脑视图", !board.single],
      ];
    if (key === "task-device" || key === "devices") {
      const task = key === "task-device";
      const choices = board.groups.map((g, i) => [
        (task ? "tasks-" : "device-") + i,
        here(g) ? "Laptop" : "Monitor",
        deviceName(g),
        task ? g.device === getActiveTaskDevice(ui.state) : here(g),
      ]);
      if (!task) choices.push(["cross", "Plus", "添加电脑"]);
      return choices;
    }
    if (key === "appearance")
      return [
        ["auto", "Monitor"],
        ["light", "Sun"],
        ["dark", "Moon"],
      ].map(([mode, icon]) => ["theme-" + mode, icon, themeNames[mode], themeMode === mode]);
    const menu = [
      [
        "appearance",
        themeMode === "auto" ? "Monitor" : themeMode === "dark" ? "Moon" : "Sun",
        "外观 · " + themeNames[themeMode],
      ],
      ...(guide
        ? [
            ["install", "Download", "安装指南"],
            ["compat", "Layers", "兼容工具"],
          ]
        : []),
      ...(!ui.helperConnected || ui.state?.github_enabled ? [["remote", "Globe", "远程只读查看"]] : []),
      ["feedback", "MessageSquare", "反馈问题"],
    ];
    if (ui.state && (ui.viewMode === "byo_github" || ui.state.auth_enabled))
      menu.push(["logout", "Lock", ui.viewMode === "byo_github" ? "退出远程查看" : "锁定页面"]);
    return menu;
  }
  async function logout() {
    if (ui.viewMode === "byo_github") {
      writeStorage(LS_BYO_KEY, null);
      if (remoteOnly) return location.assign(isLocalHostOrigin ? "/" : "/board");
      ui.byoUnlockedToken = null;
      ui.byoDetails = {};
      ui.byoRepo = null;
      ui.state = null;
      board = null;
      resetChrome();
      elApp.innerHTML = '<div class="loading">正在加载…</div>';
      await load();
      return;
    }
    try {
      await fetch("/api/auth", { method: "DELETE" });
    } catch {}
    ui.state = null;
    board = null;
    renderPasscodeGate();
  }
  function runCommand(key) {
    const [type, id] = key.split("-");
    switch (type) {
      case "home":
        return location.assign(getPublicBoardOrigin() + "/start");
      case "deleted":
        return openDeletedSkills();
      case "rename":
        return editDeviceName();
      case "install":
        return openOnboardModal();
      case "compat":
        return openCompatibility();
      case "remote":
        return openCrossDeviceModal("remote");
      case "cross":
        return openCrossDeviceModal("computer");
      case "feedback":
        return openFeedbackModal();
      case "appearance":
        return openMenu(document.getElementById("btn-more"), optionsFor("appearance"));
      case "theme":
        return chooseTheme(id);
      case "logout":
        return logout();
      case "refresh":
        ui.lastHelperSyncAt = 0;
        return load();
      case "device":
        return openDevice(+id);
      case "tasks":
        closeModal();
        ui.activeTaskDeviceId = board.groups[+id].id;
        ui.userPickedTaskDevice = true;
        ui.activeTab = "tasks";
        break;
      case "cat":
        ui.category = board.categories[+id - 1] || "";
        break;
      case "sort":
        ui.skillSort = id;
        break;
      case "single":
      case "multi":
        ui.demoLayout = type;
        break;
      case "active":
      case "all":
        ui.showAllTasks = type === "all";
        break;
      case "reset":
        ui.skillFilter = "all";
        ui.category = "";
        ui.query = "";
        break;
      default:
        return;
    }
    render();
  }
  elBtnOpenBoard.onclick = () => location.assign(isLocalHostOrigin ? "/" : "/board");
  elBtnHelperStatus.dataset.menu = "devices";
  document.getElementById("btn-more").dataset.menu = "more";
  document.getElementById("btn-close-modal").onclick = closeModal;
  elModal.addEventListener("cancel", (e) => {
    e.preventDefault();
    closeModal();
  });
  document.addEventListener("click", (e) => {
    if (e.target === elModal) {
      const r = elModal.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeModal();
      return;
    }
    const btn = e.target.closest("button");
    const data = btn?.dataset || {};
    if (data.menu) return openMenu(btn, optionsFor(data.menu));
    closeMenu();
    if (data.action === "upgrade") return copyAgentPrompt(btn, true);
    if (data.action) return runCommand(data.action);
    if (data.syncKind) return openSyncPlanModal(data.syncKind, data.syncId, data.syncAction, data.syncClient || "");
    if (data.tab || data.filter) {
      ui.activeTab = data.tab || "skills";
      if (data.filter) {
        ui.skillFilter = data.filter;
        ui.query = "";
        ui.category = "";
      }
      render();
      if (!isDemo()) {
        window.scrollTo(0, 0);
        scheduleAutoRefresh("tab");
      }
      return;
    }
    const detail = e.target.closest("[data-detail-kind]")?.dataset;
    if (detail) openDetailModal(detail.detailKind, detail.detailId);
  });
  document.addEventListener("keydown", (e) => {
    if (elModal.open) return;
    if (!popup.hidden) {
      if (e.key === "Escape") {
        popupAnchor?.focus();
        closeMenu();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const buttons = [...popup.querySelectorAll("button")];
        buttons[
          (buttons.indexOf(document.activeElement) + (e.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length
        ]?.focus();
        return;
      }
    }
    const input = document.getElementById("find");
    if (!input) return;
    if (e.key === "Escape" && e.target === input) {
      e.preventDefault();
      input.value = "";
      input.oninput();
      input.blur();
    }
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.matches("textarea,input")) {
      e.preventDefault();
      closeMenu();
      input.focus();
    }
  });
  window.addEventListener("resize", closeMenu);
  window.addEventListener("scroll", closeMenu, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") scheduleAutoRefresh("visibility");
  });
  window.addEventListener("focus", () => scheduleAutoRefresh("focus"));
  load().then(() => {
    if (guide && params.get("guide") === "install") openOnboardModal();
  });
})();
