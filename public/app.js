(() => {
  const params = new URLSearchParams(window.location.search);
  const initTab = params.get("tab");
  const HELPER_BASE = "http://127.0.0.1:4392";
  const LS_DEVICE_KEY = "agent_sync_current_device_id";
  const AUTO_REFRESH_DEBOUNCE_MS = 5000;
  const TAB_STALE_MS = 15000;
  const HELPER_COOLDOWN_MS = 12000;

  function readSavedDeviceId() {
    try {
      return window.localStorage.getItem(LS_DEVICE_KEY) || null;
    } catch {
      return null;
    }
  }

  function saveDeviceId(id) {
    try {
      if (id) window.localStorage.setItem(LS_DEVICE_KEY, id);
      else window.localStorage.removeItem(LS_DEVICE_KEY);
    } catch {
      // ignore storage restrictions
    }
  }

  const ui = {
    state: null,
    demoMode: params.get("demo") === "1",
    activeTab: ["skills", "rules", "tasks"].includes(initTab) ? initTab : "skills",
    skillSort: "category", // category | latest
    showAllTasks: false,
    activeTaskDeviceId: null,
    userPickedTaskDevice: false,
    lastLoadedAt: 0,
    lastAutoTriggerAt: 0,
    lastHelperSyncAt: 0,
    loadingInFlight: false,
    loadingPromise: null,
    activeSyncKeys: new Set(),
    toastTimer: null,
    helperConnected: false,
    helperSyncing: false,
    helperDeviceId: null,
    helperDisplayName: null,
    helperCapabilities: [],
    pinnedDeviceId: readSavedDeviceId(),
  };

  const elApp = document.getElementById("app");
  const elStickyChrome = document.getElementById("sticky-chrome");
  const elNavStrip = document.getElementById("nav-strip");
  const elNavTabs = document.getElementById("nav-tabs");
  const elNavExtra = document.getElementById("nav-extra");
  const elBtnOnboard = document.getElementById("btn-onboard");
  const elBtnHelperStatus = document.getElementById("btn-helper-status");
  const elFooter = document.getElementById("footer");
  const elFooterSource = document.getElementById("footer-source");
  const elBtnLogout = document.getElementById("btn-logout");
  const elSyncToast = document.getElementById("sync-toast");
  const elModal = document.getElementById("modal-backdrop");
  const elModalTitle = document.getElementById("modal-title");
  const elModalBody = document.getElementById("modal-body");
  const elBtnCloseModal = document.getElementById("btn-close-modal");

  const SVG_CHECK =
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.2 8.4L6.5 11.7L12.8 4.8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const SVG_CROSS =
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.2 4.2L11.8 11.8M11.8 4.2L4.2 11.8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

  const APP_DISPLAY = {
    codex: "Codex",
    antigravity: "Antigravity",
    workbuddy: "WorkBuddy",
    claude_code: "Claude Code",
    cursor: "Cursor",
  };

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

  function checkMark(note = "") {
    return `<span class="mark mark-ok" title="已同步至最新">${SVG_CHECK}</span>${note ? `<span class="mark-sub">${esc(note)}</span>` : ""}`;
  }

  function errMark(label = "") {
    return `<span class="mark mark-err tnum">${SVG_CROSS}${label ? `<span>${esc(label)}</span>` : ""}</span>`;
  }

  function syncActionKey(action, kind, id) {
    return `${action || "push"}:${kind || ""}:${id || ""}`;
  }

  function isSyncBusy(action, kind, id) {
    return ui.activeSyncKeys.has(syncActionKey(action, kind, id));
  }

  function inlineBusyHtml(action = "pull") {
    const label = action === "pull" ? "同步中…" : "上传中…";
    return `<span class="sync-inline-busy" role="status" aria-live="polite"><span class="sync-spinner" aria-hidden="true"></span><span>${label}</span></span>`;
  }

  function actionErrBtn(kind, id, label, action = "push") {
    if (isSyncBusy(action, kind, id)) {
      return inlineBusyHtml(action);
    }
    const tip =
      action === "pull"
        ? "点击直接从 GitHub 同步到本机"
        : "点击直接上传到 GitHub";
    return `<button class="action-err tnum" type="button" data-sync-action="${esc(action)}" data-sync-kind="${esc(kind)}" data-sync-id="${esc(id)}" title="${tip}">${SVG_CROSS}<span>${esc(label)}</span></button>`;
  }

  function actionErrTd(kind, id, label, action = "push", extraClasses = "") {
    if (isSyncBusy(action, kind, id)) {
      return `<td class="td-center td-action is-syncing ${extraClasses}">${inlineBusyHtml(action)}</td>`;
    }
    const tip =
      action === "pull"
        ? "点击直接从 GitHub 同步到本机"
        : "点击直接上传到 GitHub";
    return `<td class="td-center td-action ${extraClasses}" data-sync-action="${esc(action)}" data-sync-kind="${esc(kind)}" data-sync-id="${esc(id)}" title="${tip}"><button class="action-err tnum" type="button" title="${tip}">${SVG_CROSS}<span>${esc(label)}</span></button></td>`;
  }

  function syncAllBtnHtmlFor(show) {
    if (!show) return "";
    if (isSyncBusy("push", "bundle", "all-local")) {
      return `<button class="btn-outline is-busy" type="button" disabled><span class="sync-spinner" aria-hidden="true"></span><span>正在上传…</span></button>`;
    }
    return `<button class="btn-outline" type="button" data-sync-action="push" data-sync-kind="bundle" data-sync-id="all-local">全部上传至 GitHub</button>`;
  }

  function hideToast() {
    if (ui.toastTimer) {
      clearTimeout(ui.toastTimer);
      ui.toastTimer = null;
    }
    if (elSyncToast) {
      elSyncToast.hidden = true;
      elSyncToast.innerHTML = "";
      elSyncToast.className = "sync-toast";
    }
  }

  function showToast(message, tone = "ok") {
    if (!elSyncToast) return;
    hideToast();
    const isErr = tone === "err";
    const icon = isErr ? SVG_CROSS : SVG_CHECK;
    elSyncToast.className = `sync-toast ${isErr ? "is-err" : "is-ok"}`;
    elSyncToast.innerHTML = `
      <span class="sync-toast-icon">${icon}</span>
      <span>${esc(message)}</span>
      ${isErr ? '<button class="sync-toast-close" type="button" aria-label="关闭提示">×</button>' : ""}
    `;
    elSyncToast.hidden = false;
    elSyncToast.querySelector(".sync-toast-close")?.addEventListener("click", hideToast);
    ui.toastTimer = setTimeout(hideToast, isErr ? 6500 : 2800);
  }

  function dashMark() {
    return '<span class="mark-dash">—</span>';
  }

  function isCloudMode(data) {
    return (data || ui.state)?.runtime_mode === "cloud";
  }

  function canHelperAct(action) {
    return Boolean(
      ui.helperConnected &&
        Array.isArray(ui.helperCapabilities) &&
        ui.helperCapabilities.includes(action)
    );
  }

  function legendHtml(data) {
    const interactive = !isCloudMode(data) || canHelperAct("pull") || canHelperAct("push");
    const errText = interactive
      ? "未同步或旧版本（点击本机或未上传红叉可直接同步）"
      : "未同步或旧版本";
    return `
      <div class="legend">
        <span class="legend-item"><span class="mark mark-ok">${SVG_CHECK}</span>已同步至最新</span>
        <span class="legend-item"><span class="mark mark-err">${SVG_CROSS}</span>${errText}</span>
        <span class="legend-item"><span class="mark-dash">—</span>未接入或无需同步</span>
      </div>
    `;
  }

  function pickLatestIso(isos) {
    const valid = isos.filter((x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}T/.test(x));
    if (!valid.length) return null;
    return valid.sort().pop();
  }

  function getRemoteDevices(data) {
    return (data.devices || []).slice(1);
  }

  function getDeviceApps(dev, fallbackIds) {
    const installed = (dev.clients || []).filter((c) => c.installed).map((c) => c.id);
    return installed.length ? installed : fallbackIds;
  }

  function renderLockGate(errorMsg = "") {
    if (elBtnOnboard) elBtnOnboard.hidden = true;
    if (elBtnHelperStatus) elBtnHelperStatus.hidden = true;
    if (elBtnLogout) elBtnLogout.hidden = true;
    if (elNavStrip) elNavStrip.hidden = true;
    if (elFooter) elFooter.hidden = true;
    elApp.innerHTML = `
      <section class="auth-gate" aria-label="访问验证">
        <h1 class="auth-title">输入访问口令</h1>
        <p class="auth-sub">当前看板仅个人查看；验证后当前浏览器记住 30 天。</p>
        <form id="auth-form" class="auth-form">
          <input
            id="auth-passcode"
            class="auth-input"
            type="password"
            name="passcode"
            autocomplete="current-password"
            placeholder="请输入访问口令"
            required
            autofocus
          >
          <button id="auth-submit" class="btn-navy auth-submit" type="submit">进入看板</button>
          <p id="auth-err" class="auth-err" role="alert">${esc(errorMsg)}</p>
        </form>
      </section>
    `;
    const form = document.getElementById("auth-form");
    const input = document.getElementById("auth-passcode");
    const btn = document.getElementById("auth-submit");
    const errEl = document.getElementById("auth-err");
    if (input) input.focus();
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const passcode = input?.value || "";
      if (!passcode.trim()) return;
      btn.disabled = true;
      btn.textContent = "验证中…";
      errEl.textContent = "";
      try {
        const res = await fetch("/api/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ passcode }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok || !out.ok) {
          errEl.textContent = out.error || "口令不正确，请重新输入";
          btn.disabled = false;
          btn.textContent = "进入看板";
          input?.select();
          return;
        }
        await load();
      } catch (err) {
        errEl.textContent = `验证请求失败：${err.message}`;
        btn.disabled = false;
        btn.textContent = "进入看板";
      }
    });
  }

  function getCurrentDeviceId(data) {
    const state = data || ui.state;
    if (!state) return ui.helperDeviceId || ui.pinnedDeviceId || null;
    if (!isCloudMode(state)) {
      return state.local_device?.device?.id || null;
    }
    return ui.helperDeviceId || ui.pinnedDeviceId || null;
  }

  function updateTopActions() {
    const data = ui.state;
    if (!data) {
      if (elBtnOnboard) elBtnOnboard.hidden = true;
      if (elBtnHelperStatus) elBtnHelperStatus.hidden = true;
      if (elBtnLogout) elBtnLogout.hidden = true;
      return;
    }

    const connectedName = ui.helperConnected
      ? ui.helperDisplayName || ui.helperDeviceId || "本机"
      : !isCloudMode(data)
      ? data.local_device?.device?.display_name || "本机"
      : null;

    if (connectedName) {
      if (elBtnOnboard) elBtnOnboard.hidden = true;
      if (elBtnHelperStatus) {
        elBtnHelperStatus.hidden = false;
        elBtnHelperStatus.classList.toggle("is-busy", ui.helperSyncing);
        elBtnHelperStatus.innerHTML = ui.helperSyncing
          ? `<span class="status-dot"></span><span>同步中 · ${esc(connectedName)}</span>`
          : `<span class="status-dot"></span><span>已连接 · ${esc(connectedName)}</span>`;
      }
    } else {
      if (elBtnHelperStatus) elBtnHelperStatus.hidden = true;
      if (elBtnOnboard) elBtnOnboard.hidden = false;
    }

    if (elBtnLogout) {
      elBtnLogout.hidden = !data.auth_enabled;
    }
  }

  function updateFooterMeta() {
    const data = ui.state;
    updateTopActions();
    if (!data || !elFooterSource) return;
    const baseText = isCloudMode(data)
      ? `来源：${data.data_source === "github_live" ? "GitHub 私有库实时同步" : "云端脱敏快照"}（${fmtDate(data.generated_at)}）`
      : `来源：本机实时只读扫描（${fmtDate(data.generated_at)}）`;
    elFooterSource.textContent = baseText;
  }

  async function probeLocalHelper() {
    if (ui.demoMode) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 700);
    try {
      const res = await fetch(`${HELPER_BASE}/health`, {
        method: "GET",
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const info = await res.json();
      if (!info || !info.ok || !info.device_id) return null;
      const caps = Array.isArray(info.capabilities) ? info.capabilities : [];
      const changed =
        ui.helperDeviceId !== info.device_id ||
        !ui.helperConnected ||
        JSON.stringify(ui.helperCapabilities) !== JSON.stringify(caps);
      ui.helperConnected = true;
      ui.helperDeviceId = info.device_id;
      ui.helperDisplayName = info.display_name || info.device_id;
      ui.helperCapabilities = caps;
      ui.pinnedDeviceId = info.device_id;
      saveDeviceId(info.device_id);
      if (ui.state) {
        if (changed) render();
        else updateFooterMeta();
      }
      return info;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function triggerLocalHelperSync({ force = false } = {}) {
    if (ui.demoMode || !ui.helperConnected) return { reachable: false };
    const now = Date.now();
    if (!force && ui.lastHelperSyncAt && now - ui.lastHelperSyncAt < HELPER_COOLDOWN_MS) {
      return { reachable: true, skipped: true };
    }
    if (ui.helperSyncing) return { reachable: true, skipped: true };
    ui.helperSyncing = true;
    ui.lastHelperSyncAt = now;
    updateFooterMeta();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 28000);
    try {
      const res = await fetch(`${HELPER_BASE}/sync`, {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Sync-Trigger": "web-board",
        },
        body: JSON.stringify({ force }),
        signal: ctrl.signal,
      });
      if (!res.ok) return { reachable: true, ok: false };
      const out = await res.json().catch(() => ({}));
      if (out.device_id) {
        ui.helperDeviceId = out.device_id;
        ui.helperDisplayName = out.display_name || ui.helperDisplayName;
        ui.pinnedDeviceId = out.device_id;
        saveDeviceId(out.device_id);
      }
      return { reachable: true, ...out };
    } catch {
      return { reachable: false };
    } finally {
      clearTimeout(timer);
      ui.helperSyncing = false;
      updateFooterMeta();
    }
  }

  async function syncHelperAndRefresh({ forceHelper = false } = {}) {
    const info = await probeLocalHelper();
    if (!info) return;
    const syncRes = await triggerLocalHelperSync({ force: forceHelper });
    if (syncRes && (syncRes.pushed || syncRes.changed)) {
      await load({ silent: true, skipHelper: true });
    }
  }

  async function load({ silent = false, skipHelper = false, waitInFlight = false, onBeforeRender = null } = {}) {
    if (ui.loadingInFlight) {
      if (!waitInFlight || !ui.loadingPromise) return;
      try {
        await ui.loadingPromise;
      } catch {
        // continue with fresh load after prior request settles
      }
    }
    ui.loadingInFlight = true;
    const run = (async () => {
      try {
        const qs = new URLSearchParams();
        qs.set("refresh", "1");
        if (ui.demoMode) qs.set("demo", "1");
        const res = await fetch(`/api/state?${qs.toString()}`, { cache: "no-store" });
        if (res.status === 401) {
          ui.state = null;
          onBeforeRender?.();
          renderLockGate();
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        ui.state = await res.json();
        ui.lastLoadedAt = Date.now();
        if (elNavStrip) elNavStrip.hidden = false;
        if (elFooter) elFooter.hidden = false;
        onBeforeRender?.();
        render();
        if (!skipHelper && !ui.demoMode) {
          syncHelperAndRefresh();
        }
      } catch (err) {
        onBeforeRender?.();
        if (!silent || !ui.state) {
          elApp.innerHTML = `<div class="loading">读取失败：${esc(err.message)}</div>`;
        } else {
          render();
        }
      } finally {
        ui.loadingInFlight = false;
        if (ui.loadingPromise === run) ui.loadingPromise = null;
      }
    })();
    ui.loadingPromise = run;
    return run;
  }

  function scheduleAutoRefresh(reason) {
    if (!ui.state || ui.demoMode) return;
    const now = Date.now();
    if (reason === "tab" && now - ui.lastLoadedAt < TAB_STALE_MS) return;
    if (now - ui.lastAutoTriggerAt < AUTO_REFRESH_DEBOUNCE_MS) return;
    ui.lastAutoTriggerAt = now;
    load({ silent: true, skipHelper: false });
  }

  function isWorkOnlySkill(u) {
    return (
      u?.scope === "work_only" ||
      u?.category === "ant_work" ||
      u?.category_label === "蚂蚁专属"
    );
  }

  function isoMs(iso) {
    if (!iso) return 0;
    const ms = Date.parse(String(iso));
    return Number.isNaN(ms) ? 0 : ms;
  }

  function getSkillBaseline(u) {
    if (u.canonical_sha_short || u.canonical_at) {
      return {
        sha: u.canonical_sha_short || null,
        at: u.canonical_at || null,
        source: u.canonical_source || "origin/main",
      };
    }
    const devEntries = Object.values(u.by_device || {});
    const latestDev = [...devEntries].sort((a, b) => isoMs(b?.mtime) - isoMs(a?.mtime))[0];
    return {
      sha: u.origin_sha_short || latestDev?.content_sha_short || u.local?.content_sha_short || null,
      at: pickLatestIso([u.origin_at, u.github_synced ? u.github_at : null, latestDev?.mtime]),
      source: u.origin_sha_short ? "origin/main" : "latest_device",
    };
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

  function getRulesBaseline(data) {
    const rb = data.cross_device_diff?.rules_baseline;
    if (rb && (rb.canonical_sha_short || rb.canonical_at)) {
      return rb;
    }
    const devs = data.devices || [data.local_device];
    const latest = [...devs]
      .map((d) => d?.rules?.canonical_source || {})
      .sort((a, b) => isoMs(b.mtime) - isoMs(a.mtime))[0] || {};
    return {
      canonical_sha_short: latest.sha256_short || null,
      canonical_at: latest.mtime || null,
      canonical_source: "latest_device",
      in_origin_main: Boolean(latest.in_git_repo),
    };
  }

  function getActiveTaskDevice(data) {
    const devices = data?.devices?.length ? data.devices : data?.local_device ? [data.local_device] : [];
    if (!devices.length) return null;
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
    const devices = data.devices?.length ? data.devices : [data.local_device];
    const totalActiveTasks = devices.reduce(
      (sum, d) => sum + (d.automations || []).filter((a) => a.status === "ACTIVE" && !a.one_time).length,
      0
    );
    const activeTaskDev = getActiveTaskDevice(data);
    const devAutos = activeTaskDev?.automations || [];
    const devActiveTasks = devAutos.filter((a) => a.status === "ACTIVE" && !a.one_time).length;
    const devAllTasks = devAutos.length;
    const allUnified = data.cross_device_diff.unified_skills || data.local_device.skills || [];
    const skillsCount = allUnified.length;

    const tabs = [
      { id: "skills", label: "Skills", count: skillsCount },
      { id: "rules", label: "全局规则", count: null },
      { id: "tasks", label: "定时任务", count: totalActiveTasks },
    ];

    elNavTabs.innerHTML = tabs
      .map(
        (t) => `
        <button class="nav-tab" role="tab" type="button" data-tab="${t.id}" aria-selected="${ui.activeTab === t.id ? "true" : "false"}">
          ${esc(t.label)}${t.count !== null ? `<span class="nav-count">${t.count}</span>` : ""}
        </button>
      `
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

  function buildDeviceGroups(data) {
    const local = data.local_device;
    const remoteDevs = getRemoteDevices(data);
    const localApps = getDeviceApps(local, ["codex", "antigravity", "workbuddy"]);
    const primaryLabel = isCloudMode(data) ? local.device.short_label || "Home Mac" : "本机 Mac";
    const currentDeviceId = getCurrentDeviceId(data);

    const groups = [
      {
        id: local.device.id,
        label: primaryLabel,
        connected: true,
        isLocal: true,
        isCurrent: Boolean(currentDeviceId && local.device.id === currentDeviceId),
        device: local,
        apps: localApps,
      },
    ];

    if (remoteDevs.length) {
      for (const rd of remoteDevs) {
        groups.push({
          id: rd.device.id,
          label: rd.device.display_name.replace("（示例预览）", ""),
          connected: true,
          isLocal: false,
          isCurrent: Boolean(currentDeviceId && rd.device.id === currentDeviceId),
          device: rd,
          apps: getDeviceApps(rd, ["codex", "antigravity"]),
        });
      }
    } else {
      groups.push({
        id: "__work_mac_placeholder__",
        label: "Work Mac",
        connected: false,
        isLocal: false,
        isCurrent: false,
        device: null,
        apps: ["codex", "antigravity"],
      });
    }

    return groups;
  }

  function currentColClasses(g, aIdx) {
    if (!g.isCurrent) return "";
    const cls = ["is-current-col"];
    if (aIdx === 0) cls.push("is-current-start");
    if (aIdx === g.apps.length - 1) cls.push("is-current-end");
    return cls.join(" ");
  }

  // Two-tier spanner headers: Home Mac / Work Mac / GitHub all top-aligned on Tier 1!
  function renderSpannerHeaders(itemColLabel, secondColLabel, groups, githubSubLabel = "私有库", cloudSelectable = false) {
    const tier1Groups = groups
      .map((g, idx) => {
        const curCls = g.isCurrent ? "is-current-col is-current-start is-current-end" : "";
        const selCls = cloudSelectable && g.connected ? "is-selectable" : "";
        const selAttrs =
          cloudSelectable && g.connected
            ? `data-select-device="${esc(g.id)}" title="${g.isCurrent ? "当前电脑" : "点击设为当前使用的电脑"}"`
            : "";
        const tag = g.isCurrent ? '<span class="this-device-tag">本机</span>' : "";
        return `
        <th class="th-group ${idx > 0 ? "group-sep" : ""} ${curCls} ${selCls}" colspan="${g.apps.length}" ${selAttrs}>
          <span class="spanner ${g.connected ? "" : "is-inactive"}">${esc(g.label)}${tag}</span>
        </th>
      `;
      })
      .join("");

    const tier2Apps = groups
      .map((g, gIdx) =>
        g.apps
          .map(
            (aid, aIdx) =>
              `<th class="${gIdx > 0 && aIdx === 0 ? "group-sep" : ""} ${currentColClasses(g, aIdx)}">${esc(APP_DISPLAY[aid] || aid)}</th>`
          )
          .join("")
      )
      .join("");

    return `
      <thead>
        <tr class="tier-1">
          <th class="th-left" rowspan="2">${esc(itemColLabel)}</th>
          <th class="th-standalone" rowspan="2">${esc(secondColLabel)}</th>
          ${tier1Groups}
          <th class="th-group group-sep">
            <span class="spanner">GitHub</span>
          </th>
        </tr>
        <tr class="tier-2">
          ${tier2Apps}
          <th class="group-sep">${esc(githubSubLabel)}</th>
        </tr>
      </thead>
    `;
  }

  function renderSkillsExhibit(data) {
    const unified = data.cross_device_diff.unified_skills || [];
    const sharedUnified = unified.filter((u) => !isWorkOnlySkill(u));
    const groups = buildDeviceGroups(data);
    const connectedGroups = groups.filter((g) => g.connected);
    const unsyncedCount = sharedUnified.filter((s) => !s.github_synced).length;

    const enriched = unified.map((u) => {
      const workOnly = isWorkOnlySkill(u);
      const baseline = getSkillBaseline(u);
      const latestAt = workOnly
        ? pickLatestIso([u.canonical_at, ...Object.values(u.by_device || {}).map((d) => d?.mtime)])
        : baseline.at ||
          pickLatestIso([
            u.github_synced ? u.github_at : null,
            ...Object.values(u.by_device || {}).map((d) => d?.mtime),
          ]);
      let allConnectedAligned = false;
      if (!workOnly) {
        allConnectedAligned = Boolean(u.github_synced);
        for (const g of connectedGroups) {
          const devSkill = g.isLocal
            ? u.local || (u.by_device || {})[g.id]
            : (u.by_device || {})[g.id];
          if (!devSkill || devSkill.installed === false || !isDeviceSkillAligned(devSkill, baseline)) {
            allConnectedAligned = false;
            break;
          }
          const mounts = devSkill.mounts || {};
          for (const aid of g.apps) {
            const m = mounts[aid];
            if (m !== "symlink_ok" && m !== "config_dir_mount" && m !== "local_only_ok") {
              allConnectedAligned = false;
              break;
            }
          }
        }
      }
      const catKey = workOnly ? "ant_work" : u.category || "workflow";
      const catLabel = workOnly ? u.category_label || "蚂蚁专属" : u.category_label || "其他";
      return { u, workOnly, baseline, latestAt: latestAt || "", allConnectedAligned, catKey, catLabel };
    });

    const sharedEnriched = enriched.filter((e) => !e.workOnly);
    const fullyAlignedCount = sharedEnriched.filter((e) => e.allConnectedAligned).length;
    let headline;
    if (unsyncedCount > 0) {
      headline = `共 ${sharedUnified.length} 项共享 Skills，其中 ${unsyncedCount} 项尚未上传至 GitHub`;
    } else if (fullyAlignedCount === sharedUnified.length) {
      headline = `${sharedUnified.length} 项共享 Skills 已在所有已接入终端对齐`;
    } else {
      headline = `共 ${sharedUnified.length} 项共享 Skills 已同步至 GitHub（${fullyAlignedCount} 项全端对齐）`;
    }

    const catOrder = { visual: 0, writing: 1, workflow: 2, ant_work: 3 };
    if (ui.skillSort === "latest") {
      enriched.sort((a, b) => isoMs(b.latestAt) - isoMs(a.latestAt) || a.u.name.localeCompare(b.u.name));
    } else {
      enriched.sort(
        (a, b) =>
          (catOrder[a.catKey] ?? 9) - (catOrder[b.catKey] ?? 9) ||
          isoMs(b.latestAt) - isoMs(a.latestAt) ||
          a.u.name.localeCompare(b.u.name)
      );
    }

    const rowParts = [];
    const currentGroup = groups.find((g) => g.isCurrent && g.connected) || null;
    let currentDeviceHasPushable = false;
    let lastCat = null;
    for (const { u, workOnly, baseline, latestAt, catLabel } of enriched) {
      if (ui.skillSort === "category" && catLabel !== lastCat) {
        lastCat = catLabel;
        const catGroupPads = groups
          .map(
            (g, gIdx) =>
              `<td colspan="${g.apps.length}" class="${gIdx > 0 ? "group-sep" : ""} ${
                g.isCurrent ? "is-current-col is-current-start is-current-end" : ""
              }"></td>`
          )
          .join("");
        rowParts.push(
          `<tr class="cat-row"><td colspan="2">${esc(catLabel)}</td>${catGroupPads}<td class="group-sep"></td></tr>`
        );
      }
      const localSkill = u.local;
      const curDevSkill = currentGroup
        ? currentGroup.isLocal
          ? localSkill || (u.by_device || {})[currentGroup.id]
          : (u.by_device || {})[currentGroup.id]
        : null;
      const currentHoldsLatest = Boolean(
        curDevSkill &&
          curDevSkill.installed !== false &&
          isDeviceSkillAligned(curDevSkill, baseline)
      );
      const canPushSkill =
        !workOnly &&
        !u.github_synced &&
        ((!isCloudMode(data) && Boolean(localSkill)) || (canHelperAct("push") && currentHoldsLatest));
      if (canPushSkill) currentDeviceHasPushable = true;

      const groupCells = groups
        .map((g, gIdx) =>
          g.apps
            .map((aid, aIdx) => {
              const sepCls = gIdx > 0 && aIdx === 0 ? "group-sep" : "";
              const curCls = currentColClasses(g, aIdx);
              const extraCls = `${sepCls} ${curCls}`.trim();
              if (!g.connected) return `<td class="td-center ${extraCls}">${dashMark()}</td>`;
              const devSkill = g.isLocal
                ? localSkill || (u.by_device || {})[g.id]
                : (u.by_device || {})[g.id];

              if (workOnly) {
                if (!devSkill || devSkill.installed === false) {
                  return `<td class="td-center ${extraCls}">${dashMark()}</td>`;
                }
                const mountState = (devSkill.mounts || {})[aid];
                if (mountState === "symlink_ok" || mountState === "config_dir_mount" || mountState === "local_only_ok") {
                  return `<td class="td-center ${extraCls}">${checkMark()}</td>`;
                }
                if (mountState === "not_installed") {
                  return `<td class="td-center ${extraCls}">${dashMark()}</td>`;
                }
                return `<td class="td-center ${extraCls}">${errMark("未装")}</td>`;
              }

              const canPullHere = Boolean(g.isCurrent && u.github_synced && canHelperAct("pull"));
              if (!devSkill || devSkill.installed === false) {
                return canPullHere
                  ? actionErrTd("skill", u.name, "未装", "pull", extraCls)
                  : `<td class="td-center ${extraCls}">${errMark("未装")}</td>`;
              }
              const mountState = (devSkill.mounts || {})[aid];
              if (mountState === "not_installed") {
                return `<td class="td-center ${extraCls}">${dashMark()}</td>`;
              }
              if (mountState !== "symlink_ok" && mountState !== "config_dir_mount" && mountState !== "local_only_ok") {
                return canPullHere
                  ? actionErrTd("skill", u.name, "未装", "pull", extraCls)
                  : `<td class="td-center ${extraCls}">${errMark("未装")}</td>`;
              }
              if (isDeviceSkillAligned(devSkill, baseline)) {
                return `<td class="td-center ${extraCls}">${checkMark()}</td>`;
              }
              const oldLbl = fmtShortDay(devSkill.mtime) || "旧版";
              return canPullHere
                ? actionErrTd("skill", u.name, oldLbl, "pull", extraCls)
                : `<td class="td-center ${extraCls}">${errMark(oldLbl)}</td>`;
            })
            .join("")
        )
        .join("");

      const ghTd = workOnly
        ? `<td class="td-center group-sep">${dashMark()}</td>`
        : u.github_synced
        ? `<td class="td-center group-sep">${checkMark()}</td>`
        : canPushSkill
        ? actionErrTd("skill", u.name, "未上传", "push", "group-sep")
        : `<td class="td-center group-sep">${errMark("未上传")}</td>`;

      rowParts.push(`
        <tr>
          <td class="td-item is-clickable-item" data-detail-kind="skill" data-detail-id="${esc(u.name)}" title="点击查看技能说明">
            <div class="item-title">${esc(u.name)}</div>
            <div class="item-desc">${esc(u.description || (workOnly ? "公司内部专用技能" : "共享技能"))}</div>
          </td>
          <td class="td-ver">${fmtDateHtml(latestAt)}</td>
          ${groupCells}
          ${ghTd}
        </tr>
      `);
    }

    const rulesBaselineForBtn = getRulesBaseline(data);
    const ghRulesSyncedForBtn =
      Boolean(rulesBaselineForBtn.in_origin_main || data.local_device?.rules?.canonical_source?.in_git_repo) &&
      rulesBaselineForBtn.canonical_source !== "device_ahead";
    const curDevRulesForBtn = currentGroup?.device?.rules?.canonical_source || {};
    const currentHoldsLatestRulesForBtn = Boolean(
      currentGroup &&
        (!rulesBaselineForBtn.canonical_sha_short ||
          !curDevRulesForBtn.sha256_short ||
          curDevRulesForBtn.sha256_short === rulesBaselineForBtn.canonical_sha_short)
    );
    const showSyncAllBtn =
      (!isCloudMode(data) && (unsyncedCount > 0 || !data.local_device.rules.canonical_source.in_git_repo)) ||
      (canHelperAct("push") &&
        (currentDeviceHasPushable || (!ghRulesSyncedForBtn && currentHoldsLatestRulesForBtn)));

    const syncAllBtnHtml = syncAllBtnHtmlFor(showSyncAllBtn);

    return `
      <section>
        <div class="exhibit-head">
          <div>
            <h1 class="action-title">${esc(headline)}</h1>
            ${legendHtml(data)}
          </div>
          ${syncAllBtnHtml}
        </div>
        <div class="table-wrap">
          <table class="c-table">
            ${renderSpannerHeaders("Skill", "最新版本", groups, "私有库", isCloudMode(data) && !ui.helperConnected)}
            <tbody>${rowParts.join("")}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderRulesExhibit(data) {
    const local = data.local_device;
    const rules = local.rules;
    const src = rules.canonical_source;
    const helper = rules.sync_helper || {};
    const groups = buildDeviceGroups(data);
    const rulesBaseline = getRulesBaseline(data);
    const baselineSha = rulesBaseline.canonical_sha_short;
    const baselineAt = rulesBaseline.canonical_at || src.mtime;
    const inOriginMain = Boolean(rulesBaseline.in_origin_main || src.in_git_repo);
    const ghRulesSynced = inOriginMain && rulesBaseline.canonical_source !== "device_ahead";
    const currentGroup = groups.find((g) => g.isCurrent && g.connected) || null;
    const curDevRules = currentGroup?.device?.rules?.canonical_source || {};
    const currentHoldsLatestRules = Boolean(
      currentGroup &&
        (!baselineSha || !curDevRules.sha256_short || curDevRules.sha256_short === baselineSha)
    );
    const canPushRules =
      !ghRulesSynced && (!isCloudMode(data) || (canHelperAct("push") && currentHoldsLatestRules));
    const canPullRules = Boolean(ghRulesSynced && canHelperAct("pull"));

    const targetsByClient = {};
    for (const t of rules.targets || []) {
      (targetsByClient[t.client_id] ||= []).push(t);
    }

    let allDevicesAligned = ghRulesSynced;
    const ruleRowCells = groups
      .map((g, gIdx) =>
        g.apps
          .map((aid, aIdx) => {
            const sepCls = gIdx > 0 && aIdx === 0 ? "group-sep" : "";
            const curCls = currentColClasses(g, aIdx);
            const extraCls = `${sepCls} ${curCls}`.trim();
            if (!g.connected) return `<td class="td-center ${extraCls}">${dashMark()}</td>`;
            const devSrc = g.device?.rules?.canonical_source || {};
            const devMatchesBaseline =
              !baselineSha || !devSrc.sha256_short
                ? true
                : devSrc.sha256_short === baselineSha;

            if (!devMatchesBaseline) {
              allDevicesAligned = false;
              const oldLbl = fmtShortDay(devSrc.mtime) || "旧版";
              return g.isCurrent && canPullRules
                ? actionErrTd("rule", "global-rules", oldLbl, "pull", extraCls)
                : `<td class="td-center ${extraCls}">${errMark(oldLbl)}</td>`;
            }

            if (g.isLocal) {
              if (aid === "codex") return `<td class="td-center ${extraCls}">${checkMark()}</td>`;
              const list = targetsByClient[aid] || [];
              if (!list.length) return `<td class="td-center ${extraCls}">${dashMark()}</td>`;
              const allOk = list.every((t) => t.synced);
              if (!allOk) allDevicesAligned = false;
              return allOk
                ? `<td class="td-center ${extraCls}">${checkMark()}</td>`
                : g.isCurrent && canHelperAct("pull")
                ? actionErrTd("rule", "global-rules", "有差异", "pull", extraCls)
                : `<td class="td-center ${extraCls}">${errMark("有差异")}</td>`;
            }

            const remoteClient = (g.device?.clients || []).find((c) => c.id === aid);
            if (remoteClient && remoteClient.rules_status === "drifted") {
              allDevicesAligned = false;
              return g.isCurrent && canHelperAct("pull")
                ? actionErrTd("rule", "global-rules", "有差异", "pull", extraCls)
                : `<td class="td-center ${extraCls}">${errMark("有差异")}</td>`;
            }
            return `<td class="td-center ${extraCls}">${checkMark()}</td>`;
          })
          .join("")
      )
      .join("");

    const headline = !ghRulesSynced
      ? "全局规则有本机更新，尚未上传至 GitHub 供其他电脑同步"
      : allDevicesAligned
      ? isCloudMode(data)
        ? "已接入终端与 GitHub 的全局规则均已对齐"
        : "本机与远端的全局规则均已对齐"
      : "全局规则以 GitHub 远端为基准，部分终端待拉取最新规则";

    const extras = rules.app_extras || [];
    const extrasLine = extras.length
      ? `<div class="rule-sub-alert"><span>各软件独有部分（同步时各自保留，互不覆盖）：${extras.map((e) => `${esc(e.client)} ${esc(e.note)}`).join("；")}。</span></div>`
      : "";

    const helperNoteHtml =
      !isCloudMode(data) && helper.exists && !helper.in_git_repo
        ? `<div class="rule-sub-alert"><span>规则同步程序尚未上传至 GitHub</span>${actionErrBtn("rule", "sync-helper", "直接上传")}</div>`
        : "";

    const digest = rules.digest || [];
    const inlineCodeFmt = (txt) => esc(txt).replace(/`([^`]+)`/g, "<code>$1</code>");
    const digestRows = digest
      .map(
        (g) => `
        <div class="digest-row">
          <div class="digest-topic">${esc(g.topic)}</div>
          <ul class="digest-items">
            ${g.items.map((it) => `<li>${inlineCodeFmt(it)}</li>`).join("")}
          </ul>
        </div>
      `
      )
      .join("");

    return `
      <section>
        <div class="exhibit-head">
          <div>
            <h1 class="action-title">${esc(headline)}</h1>
            ${legendHtml(data)}
          </div>
          ${syncAllBtnHtmlFor(canPushRules)}
        </div>
        <div class="table-wrap">
          <table class="c-table">
            ${renderSpannerHeaders("规则文档", "最新版本", groups, "私有库", isCloudMode(data) && !ui.helperConnected)}
            <tbody>
              <tr>
                <td class="td-item is-clickable-item" data-detail-kind="rule" data-detail-id="global-rules" title="点击查看规则全文">
                  <div class="item-title">全局协作规则</div>
                  <div class="item-desc">跨软件同步公共规则段落，保留各软件自己的独有内容</div>
                </td>
                <td class="td-ver">${fmtDateHtml(baselineAt)}</td>
                ${ruleRowCells}
                ${
                  ghRulesSynced
                    ? `<td class="td-center group-sep">${checkMark()}</td>`
                    : canPushRules
                    ? actionErrTd("rule", "global-rules", "未上传", "push", "group-sep")
                    : `<td class="td-center group-sep">${errMark("未上传")}</td>`
                }
              </tr>
            </tbody>
          </table>
        </div>
        ${extrasLine}
        ${helperNoteHtml}
        <div class="digest-block">
          <div class="digest-head">
            <h2>当前生效规则条纲（共 ${digest.reduce((acc, g) => acc + g.items.length, 0)} 条）</h2>
            <button class="link-btn" type="button" data-detail-kind="rule" data-detail-id="global-rules">查看原始全文</button>
          </div>
          <div class="digest-list">${digestRows}</div>
        </div>
      </section>
    `;
  }

  function getTaskDeviceLabel(dev, idx, isCloud) {
    if (idx === 0) {
      return isCloud ? dev.device?.short_label || "Home Mac" : "Home Mac";
    }
    return (dev.device?.display_name || dev.device?.id || "Work Mac").replace("（示例预览）", "");
  }

  function renderDeviceTaskTable(dev) {
    const allAutos = dev.automations || [];
    const activeAutos = allAutos.filter((a) => a.status === "ACTIVE" && !a.one_time);
    const list = ui.showAllTasks ? allAutos : activeAutos;

    const agentOrder = { codex: 0, antigravity: 1, workbuddy: 2, macos: 3 };
    const sorted = [...list].sort(
      (a, b) =>
        (agentOrder[a.agent] ?? 9) - (agentOrder[b.agent] ?? 9) ||
        (a.status === "ACTIVE" ? 0 : 1) - (b.status === "ACTIVE" ? 0 : 1) ||
        (a.one_time ? 1 : 0) - (b.one_time ? 1 : 0) ||
        (a.short_name || a.name || "").localeCompare(b.short_name || b.name || "")
    );

    const rowParts = [];
    let lastAgent = null;
    for (const a of sorted) {
      const aLabel = a.agent_label || "Codex";
      if (aLabel !== lastAgent) {
        lastAgent = aLabel;
        rowParts.push(`<tr class="cat-row"><td colspan="5">${esc(aLabel)}</td></tr>`);
      }
      const statusCell = a.status === "ACTIVE" ? checkMark() : errMark("暂停");
      const timeCell = a.last_run_at ? fmtDateHtml(a.last_run_at) : dashMark();
      const ghCell = a.syncs_github ? checkMark() : dashMark();
      const onceTag = ui.showAllTasks && a.one_time ? '<span class="tag-once">一次性</span>' : "";
      rowParts.push(`
        <tr class="is-clickable" data-detail-kind="task" data-detail-id="${esc(a.id)}">
          <td class="td-item">
            <div class="item-title">${esc(a.short_name || a.name)}${onceTag}</div>
            <div class="item-desc">${esc(a.short_desc || a.category_label || "")}</div>
          </td>
          <td class="td-center">${statusCell}</td>
          <td class="td-sched">${esc(a.schedule_human || "—")}</td>
          <td class="td-ver">${timeCell}</td>
          <td class="td-center">${ghCell}</td>
        </tr>
      `);
    }

    const pausedOrOnceCount = allAutos.length - activeAutos.length;
    const metaText = ui.showAllTasks
      ? `共 ${allAutos.length} 项（运行中 ${activeAutos.length} · 已暂停或一次性 ${pausedOrOnceCount}）`
      : pausedOrOnceCount > 0
      ? `${activeAutos.length} 项运行中（另 ${pausedOrOnceCount} 项已暂停或一次性收进「全部」）`
      : `${activeAutos.length} 项运行中`;

    return {
      metaText,
      tableHtml: `
        <div class="table-wrap" data-task-device="${esc(dev.device?.id || "")}">
          <table class="c-table task-table">
            <colgroup>
              <col>
              <col style="width: 82px;">
              <col style="width: 212px;">
              <col style="width: 112px;">
              <col style="width: 116px;">
            </colgroup>
            <thead>
              <tr>
                <th class="th-left">任务名与说明</th>
                <th>状态</th>
                <th class="th-left" style="padding-left: 8px;">周期</th>
                <th>上次运行</th>
                <th>是否推送 GitHub</th>
              </tr>
            </thead>
            <tbody>${rowParts.join("") || '<tr><td colspan="5" class="loading">暂无运行中的周期任务</td></tr>'}</tbody>
          </table>
        </div>
      `,
    };
  }

  function renderTasksExhibit(data) {
    const devices = data.devices?.length ? data.devices : [data.local_device];
    const isCloud = isCloudMode(data);
    const currentDevId = getCurrentDeviceId(data);
    const activeDev = getActiveTaskDevice(data) || devices[0];
    const activeDevId = activeDev?.device?.id || "";

    const summaryParts = [];
    let totalActive = 0;
    for (let i = 0; i < devices.length; i += 1) {
      const d = devices[i];
      const count = (d.automations || []).filter((a) => a.status === "ACTIVE" && !a.one_time).length;
      totalActive += count;
      summaryParts.push(`${getTaskDeviceLabel(d, i, isCloud)} ${count} 项`);
    }

    const headline =
      devices.length > 1
        ? `共 ${totalActive} 项定时任务运行中（${summaryParts.join("、")}）`
        : `Home Mac 共有 ${totalActive} 项定时任务运行中`;

    const deviceTabsHtml = devices
      .map((dev, idx) => {
        const devId = dev.device?.id || `dev-${idx}`;
        const label = getTaskDeviceLabel(dev, idx, isCloud);
        const allCount = (dev.automations || []).length;
        const actCount = (dev.automations || []).filter((a) => a.status === "ACTIVE" && !a.one_time).length;
        const badgeNum = ui.showAllTasks ? allCount : actCount;
        const isSelected = devId === activeDevId;
        const isCurrentDev = Boolean(currentDevId && devId === currentDevId);
        const curTag = isCurrentDev ? '<span class="this-device-tag">本机</span>' : "";
        return `
          <button
            class="device-tab"
            type="button"
            role="tab"
            aria-selected="${isSelected ? "true" : "false"}"
            data-task-device-tab="${esc(devId)}"
          >
            <span>${esc(label)}</span>${curTag}<span class="device-tab-count">${badgeNum}</span>
          </button>
        `;
      })
      .join("");

    const { metaText, tableHtml } = renderDeviceTaskTable(activeDev);

    return `
      <section>
        <div class="exhibit-head">
          <div>
            <h1 class="action-title">${esc(headline)}</h1>
            <div class="legend">
              <span class="legend-item"><span class="mark mark-ok">${SVG_CHECK}</span>运行中 / 推送 GitHub</span>
              <span class="legend-item"><span class="mark mark-err">${SVG_CROSS}</span>已暂停</span>
              <span class="legend-item"><span class="mark-dash">—</span>仅本地运行或暂无记录</span>
            </div>
          </div>
        </div>
        <div class="device-tabs-bar">
          <div class="device-tabs" role="tablist" aria-label="按电脑切换定时任务">${deviceTabsHtml}</div>
          <span class="sub-section-meta">${esc(metaText)}</span>
        </div>
        ${tableHtml}
      </section>
    `;
  }

  function renderMarkdownLite(md) {
    const lines = String(md || "").split("\n");
    const out = [];
    let inList = false;
    let inCode = false;
    let codeBuf = [];

    function inlineFmt(str) {
      return esc(str)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    }

    function closeList() {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
    }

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
        const lvl = hm[1].length;
        out.push(`<h${lvl}>${inlineFmt(hm[2])}</h${lvl}>`);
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
    if (inCode && codeBuf.length) {
      out.push(`<pre><code>${esc(codeBuf.join("\n"))}</code></pre>`);
    }
    return out.join("");
  }

  async function openDetailModal(kind, id) {
    elModalTitle.textContent = id;
    elModalBody.innerHTML = '<div class="loading">正在读取详情…</div>';
    elModal.hidden = false;
    document.body.classList.add("modal-open");
    try {
      const res = await fetch(`/api/detail?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const d = data.detail;
      elModalTitle.textContent = d.title;
      const filesHtml =
        d.files && d.files.length > 1
          ? `<details class="detail-files"><summary>包含 ${d.file_count} 个文件</summary><ul>${d.files.map((f) => `<li>${esc(f)}</li>`).join("")}</ul></details>`
          : "";
      elModalBody.innerHTML = `
        <div class="detail-meta">
          <span>${esc(d.subtitle || "")}</span>
          <span class="tnum">${d.updated_at ? `最近更新 ${esc(fmtDate(d.updated_at))}` : ""}</span>
        </div>
        <div class="md-view">${renderMarkdownLite(d.markdown || "")}</div>
        ${filesHtml}
      `;
    } catch (err) {
      elModalBody.innerHTML = `<div class="loading">无法读取详情：${esc(err.message)}</div>`;
    }
  }

  async function runDirectSync(kind, id, action = "push") {
    const key = syncActionKey(action, kind, id);
    if (ui.activeSyncKeys.has(key)) return;
    const isPull = action === "pull";
    const useHelper = ui.helperConnected && (isCloudMode() || isPull || canHelperAct(action));

    ui.activeSyncKeys.add(key);
    render();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45000);
    try {
      const applyUrl = useHelper ? `${HELPER_BASE}/apply-action` : "/api/sync-action";
      const applyBody = useHelper
        ? { action, kind, id, confirmed: true }
        : { kind, id, confirmed: true };
      const res = await fetch(applyUrl, {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Sync-Confirm": "1",
        },
        body: JSON.stringify(applyBody),
        signal: ctrl.signal,
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) {
        throw new Error(out.error || `同步失败（HTTP ${res.status}）`);
      }
      await load({
        silent: true,
        skipHelper: useHelper,
        waitInFlight: true,
        onBeforeRender: () => ui.activeSyncKeys.delete(key),
      });
      showToast(out.message || (isPull ? "已同步到本机" : "已上传到 GitHub"), "ok");
    } catch (err) {
      ui.activeSyncKeys.delete(key);
      render();
      const msg =
        err && err.name === "AbortError"
          ? "同步超时，请检查本机同步助手是否运行后重试"
          : err?.message || "同步失败，请稍后重试";
      showToast(msg, "err");
    } finally {
      clearTimeout(timer);
      if (ui.activeSyncKeys.has(key)) {
        ui.activeSyncKeys.delete(key);
        render();
      }
    }
  }

  function openOnboardModal() {
    const promptText = ui.state?.onboard_prompt || "请先完成页面加载或解锁后重试。";
    elModalTitle.textContent = "接入新电脑";
    elModalBody.innerHTML = `
      <div class="modal-meta">
        <span>复制下面这段 Prompt，发给另一台电脑上的任意 AI 工具（Codex / Antigravity / Claude Code 等）一步完成接入</span>
        <button id="btn-copy-prompt" class="btn-navy" type="button">复制 Prompt</button>
      </div>
      <pre id="onboard-prompt" class="prompt-pre">${esc(promptText)}</pre>
    `;
    elModal.hidden = false;
    document.body.classList.add("modal-open");

    const btnCopy = document.getElementById("btn-copy-prompt");
    if (btnCopy) {
      btnCopy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(promptText);
          btnCopy.textContent = "已复制";
          setTimeout(() => {
            btnCopy.textContent = "复制 Prompt";
          }, 1500);
        } catch {
          btnCopy.textContent = "请手动复制";
        }
      });
    }
  }

  function openSnapshotModal() {
    if (!ui.state) return;
    const bundle = ui.state.shareable_snapshot;
    const pretty = JSON.stringify(bundle.snapshot, null, 2);
    const guardText = bundle.secret_guard_passed ? "隐私检查通过（不含提示词、密钥或本机用户名）" : "检测到敏感信息，已拦截";
    elModalTitle.textContent = "脱敏上报数据";
    elModalBody.innerHTML = `
      <div class="modal-meta">
        <span>${guardText}</span>
        <button id="btn-copy-json" class="btn-outline" type="button">复制</button>
      </div>
      <pre class="json-pre">${esc(pretty)}</pre>
    `;
    elModal.hidden = false;
    document.body.classList.add("modal-open");

    const btnCopy = document.getElementById("btn-copy-json");
    if (btnCopy) {
      btnCopy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(pretty);
          btnCopy.textContent = "已复制";
          setTimeout(() => {
            btnCopy.textContent = "复制";
          }, 1200);
        } catch {
          btnCopy.textContent = "请手动复制";
        }
      });
    }
  }

  function closeModal() {
    elModal.hidden = true;
    document.body.classList.remove("modal-open");
  }

  function render() {
    const data = ui.state;
    if (!data) return;

    updateFooterMeta();

    renderNav(data);

    let html = "";
    if (ui.activeTab === "skills") html = renderSkillsExhibit(data);
    else if (ui.activeTab === "rules") html = renderRulesExhibit(data);
    else html = renderTasksExhibit(data);

    elApp.innerHTML = html;

    // In cloud mode without local helper, allow clicking a device column header to pin current computer highlight
    elApp.querySelectorAll("[data-select-device]").forEach((th) => {
      th.addEventListener("click", (e) => {
        e.stopPropagation();
        if (ui.helperConnected) return;
        const devId = th.getAttribute("data-select-device");
        if (!devId) return;
        ui.pinnedDeviceId = devId;
        saveDeviceId(devId);
        render();
      });
    });

    // Clicking any actionable red-cross cell directly starts syncing with inline loading state
    elApp.querySelectorAll("[data-sync-kind]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        runDirectSync(
          el.getAttribute("data-sync-kind"),
          el.getAttribute("data-sync-id"),
          el.getAttribute("data-sync-action") || "push"
        );
      });
    });

    // Switching device tabs in Scheduled Tasks view (Home Mac / Work Mac)
    elApp.querySelectorAll("[data-task-device-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const devId = btn.getAttribute("data-task-device-tab");
        if (!devId) return;
        ui.activeTaskDeviceId = devId;
        ui.userPickedTaskDevice = true;
        render();
      });
    });

    // Clicking any row opens readable Markdown detail view
    elApp.querySelectorAll("[data-detail-kind]").forEach((row) => {
      row.addEventListener("click", () => {
        openDetailModal(row.getAttribute("data-detail-kind"), row.getAttribute("data-detail-id"));
      });
    });
  }

  elBtnOnboard?.addEventListener("click", openOnboardModal);
  elBtnHelperStatus?.addEventListener("click", openOnboardModal);
  elBtnLogout?.addEventListener("click", async () => {
    try {
      await fetch("/api/auth", { method: "DELETE" });
    } catch {
      // ignore network error on lock
    }
    ui.state = null;
    renderLockGate();
  });
  elBtnCloseModal.addEventListener("click", closeModal);
  elModal.addEventListener("click", (e) => {
    if (e.target === elModal) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !elModal.hidden) closeModal();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      scheduleAutoRefresh("visibility");
    }
  });
  window.addEventListener("focus", () => {
    scheduleAutoRefresh("focus");
  });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) {
      scheduleAutoRefresh("pageshow");
    }
  });

  function updateStickyShadow() {
    if (!elStickyChrome) return;
    elStickyChrome.classList.toggle("is-scrolled", window.scrollY > 4);
  }
  window.addEventListener("scroll", updateStickyShadow, { passive: true });
  updateStickyShadow();

  probeLocalHelper();
  load();
})();
