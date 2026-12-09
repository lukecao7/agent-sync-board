(() => {
  const params = new URLSearchParams(window.location.search);
  const initTab = params.get("tab");
  const ui = {
    state: null,
    demoMode: params.get("demo") === "1",
    activeTab: ["skills", "rules", "tasks"].includes(initTab) ? initTab : "skills",
    skillSort: "category", // category | latest
    showAllTasks: false,
  };

  const elApp = document.getElementById("app");
  const elNavStrip = document.getElementById("nav-strip");
  const elNavTabs = document.getElementById("nav-tabs");
  const elNavExtra = document.getElementById("nav-extra");
  const elBtnOnboard = document.getElementById("btn-onboard");
  const elFooter = document.getElementById("footer");
  const elFooterSource = document.getElementById("footer-source");
  const elBtnLogout = document.getElementById("btn-logout");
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

  function actionErrBtn(kind, id, label) {
    return `<button class="action-err tnum" type="button" data-sync-kind="${esc(kind)}" data-sync-id="${esc(id)}" title="点击预览并确认上传到 GitHub">${SVG_CROSS}<span>${esc(label)}</span></button>`;
  }

  function dashMark() {
    return '<span class="mark-dash">—</span>';
  }

  function isCloudMode(data) {
    return (data || ui.state)?.runtime_mode === "cloud";
  }

  function legendHtml(data) {
    const errText = isCloudMode(data)
      ? "未同步或旧版本"
      : "未同步或旧版本（点击未上传可直接预览并上传）";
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

  async function load() {
    try {
      const qs = new URLSearchParams();
      qs.set("refresh", "1");
      if (ui.demoMode) qs.set("demo", "1");
      const res = await fetch(`/api/state?${qs.toString()}`);
      if (res.status === 401) {
        ui.state = null;
        renderLockGate();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      ui.state = await res.json();
      if (elBtnOnboard) elBtnOnboard.hidden = false;
      if (elNavStrip) elNavStrip.hidden = false;
      if (elFooter) elFooter.hidden = false;
      render();
    } catch (err) {
      elApp.innerHTML = `<div class="loading">读取失败：${esc(err.message)}</div>`;
    }
  }

  function renderNav(data) {
    const local = data.local_device;
    const remoteDevs = getRemoteDevices(data);
    const recurringActiveTasks = (local.automations || []).filter((a) => a.status === "ACTIVE" && !a.one_time).length;
    const totalTasks = (local.automations || []).length;
    const activeDiffTasks = (data.cross_device_diff.automation_diffs || []).filter(
      (row) => !row.one_time && Object.values(row.presence || {}).some((p) => p && p.status === "ACTIVE")
    ).length;
    const taskCount = remoteDevs.length ? activeDiffTasks : recurringActiveTasks;
    const skillsCount = (data.cross_device_diff.unified_skills || local.skills || []).length;

    const tabs = [
      { id: "skills", label: "Skills", count: skillsCount },
      { id: "rules", label: "全局规则", count: null },
      { id: "tasks", label: "定时任务", count: taskCount },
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
        <button class="scope-btn ${!ui.showAllTasks ? "active" : ""}" type="button" data-scope="active">周期运行 (${recurringActiveTasks})</button>
        <button class="scope-btn ${ui.showAllTasks ? "active" : ""}" type="button" data-scope="all">全部 (${totalTasks})</button>
      `;
    } else {
      elNavExtra.innerHTML = "";
    }

    elNavTabs.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ui.activeTab = btn.getAttribute("data-tab");
        render();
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

    const groups = [
      {
        id: local.device.id,
        label: primaryLabel,
        connected: true,
        isLocal: true,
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
        device: null,
        apps: ["codex", "antigravity"],
      });
    }

    return groups;
  }

  // Two-tier spanner headers: 本机 Mac / Work Mac / GitHub all top-aligned on Tier 1!
  function renderSpannerHeaders(itemColLabel, secondColLabel, groups, githubSubLabel = "私有库") {
    const tier1Groups = groups
      .map(
        (g, idx) => `
        <th class="th-group ${idx > 0 ? "group-sep" : ""}" colspan="${g.apps.length}">
          <span class="spanner ${g.connected ? "" : "is-inactive"}">${esc(g.label)}</span>
        </th>
      `
      )
      .join("");

    const tier2Apps = groups
      .map((g, gIdx) =>
        g.apps
          .map(
            (aid, aIdx) =>
              `<th class="${gIdx > 0 && aIdx === 0 ? "group-sep" : ""}">${esc(APP_DISPLAY[aid] || aid)}</th>`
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
    const groups = buildDeviceGroups(data);
    const unsyncedCount = unified.filter((s) => !s.github_synced).length;
    const totalCols = 3 + groups.reduce((acc, g) => acc + g.apps.length, 0);

    const headline =
      unsyncedCount > 0
        ? `共 ${unified.length} 项 Skills 已在本机全部对齐，其中 ${unsyncedCount} 项尚未上传至 GitHub`
        : `${unified.length} 项 Skills 已在所有已接入终端对齐`;

    const enriched = unified.map((u) => {
      const localSkill = u.local;
      const localEffectiveAt = localSkill
        ? localSkill.github_synced && localSkill.github_at
          ? localSkill.github_at
          : localSkill.mtime
        : null;
      const remoteTimes = Object.entries(u.by_device || {})
        .filter(([did]) => !localSkill || did !== data.local_device.device.id)
        .map(([, d]) => d.mtime);
      const latestAt = pickLatestIso([u.github_synced ? u.github_at : null, localEffectiveAt, ...remoteTimes]);
      return { u, latestAt: latestAt || "" };
    });

    const catOrder = { visual: 0, writing: 1, workflow: 2 };
    if (ui.skillSort === "latest") {
      enriched.sort((a, b) => (b.latestAt || "").localeCompare(a.latestAt || "") || a.u.name.localeCompare(b.u.name));
    } else {
      enriched.sort(
        (a, b) =>
          (catOrder[a.u.category] ?? 9) - (catOrder[b.u.category] ?? 9) ||
          (b.latestAt || "").localeCompare(a.latestAt || "") ||
          a.u.name.localeCompare(b.u.name)
      );
    }

    const rowParts = [];
    let lastCat = null;
    for (const { u, latestAt } of enriched) {
      if (ui.skillSort === "category" && u.category_label !== lastCat) {
        lastCat = u.category_label;
        rowParts.push(`<tr class="cat-row"><td colspan="${totalCols}">${esc(u.category_label || "其他")}</td></tr>`);
      }
      const localSkill = u.local;
      const groupCells = groups
        .map((g, gIdx) =>
          g.apps
            .map((aid, aIdx) => {
              const sepCls = gIdx > 0 && aIdx === 0 ? "group-sep" : "";
              if (!g.connected) return `<td class="td-center ${sepCls}">${dashMark()}</td>`;
              if (g.isLocal) {
                if (!localSkill) return `<td class="td-center ${sepCls}">${errMark("未装")}</td>`;
                const m = localSkill.mounts[aid];
                if (m === "symlink_ok" || m === "config_dir_mount" || m === "local_only_ok") {
                  return `<td class="td-center ${sepCls}">${checkMark()}</td>`;
                }
                if (m === "not_installed") return `<td class="td-center ${sepCls}">${dashMark()}</td>`;
                return `<td class="td-center ${sepCls}">${errMark("未装")}</td>`;
              }
              const rs = (u.by_device || {})[g.id];
              if (!rs || rs.installed === false || !rs.content_sha_short) {
                return `<td class="td-center ${sepCls}">${errMark("未装")}</td>`;
              }
              const mountState = (rs.mounts || {})[aid];
              if (mountState === "missing" || mountState === "not_installed") {
                return `<td class="td-center ${sepCls}">${errMark("未装")}</td>`;
              }
              if (!localSkill || rs.content_sha_short === localSkill.content_sha_short) {
                return `<td class="td-center ${sepCls}">${checkMark()}</td>`;
              }
              return `<td class="td-center ${sepCls}">${errMark(fmtShortDay(rs.mtime) || "旧版")}</td>`;
            })
            .join("")
        )
        .join("");

      const ghCell = u.github_synced
        ? checkMark()
        : localSkill && !isCloudMode(data)
        ? actionErrBtn("skill", u.name, "未上传")
        : errMark("未上传");

      rowParts.push(`
        <tr class="is-clickable" data-detail-kind="skill" data-detail-id="${esc(u.name)}">
          <td class="td-item">
            <div class="item-title">${esc(u.name)}</div>
            <div class="item-desc">${esc(u.description || "共享技能")}</div>
          </td>
          <td class="td-ver">${fmtDateHtml(latestAt)}</td>
          ${groupCells}
          <td class="td-center group-sep">${ghCell}</td>
        </tr>
      `);
    }

    const syncAllBtnHtml =
      !isCloudMode(data) && (unsyncedCount > 0 || !data.local_device.rules.canonical_source.in_git_repo)
        ? `<button class="btn-outline" type="button" data-sync-kind="bundle" data-sync-id="all-local">全部上传至 GitHub</button>`
        : "";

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
            ${renderSpannerHeaders("Skill", "最新版本", groups, "私有库")}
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

    const targetsByClient = {};
    for (const t of rules.targets || []) {
      (targetsByClient[t.client_id] ||= []).push(t);
    }

    const headline = !src.in_git_repo
      ? "本机 3 款软件的全局规则已对齐，但尚未上传至 GitHub 供其他电脑同步"
      : isCloudMode(data)
      ? "已接入终端与 GitHub 的全局规则均已对齐"
      : "本机与远端的全局规则均已对齐";

    const ruleRowCells = groups
      .map((g, gIdx) =>
        g.apps
          .map((aid, aIdx) => {
            const sepCls = gIdx > 0 && aIdx === 0 ? "group-sep" : "";
            if (!g.connected) return `<td class="td-center ${sepCls}">${dashMark()}</td>`;
            if (g.isLocal) {
              if (aid === "codex") return `<td class="td-center ${sepCls}">${checkMark()}</td>`;
              const list = targetsByClient[aid] || [];
              if (!list.length) return `<td class="td-center ${sepCls}">${dashMark()}</td>`;
              const allOk = list.every((t) => t.synced);
              return allOk
                ? `<td class="td-center ${sepCls}">${checkMark()}</td>`
                : `<td class="td-center ${sepCls}">${errMark("有差异")}</td>`;
            }
            const rSrc = g.device.rules.canonical_source;
            if (rSrc.sha256_short && rSrc.sha256_short === src.sha256_short) {
              return `<td class="td-center ${sepCls}">${checkMark()}</td>`;
            }
            return `<td class="td-center ${sepCls}">${errMark(fmtShortDay(rSrc.mtime) || "旧版")}</td>`;
          })
          .join("")
      )
      .join("");

    const extras = rules.app_extras || [];
    const extrasLine = extras.length
      ? `<div class="rule-sub-alert"><span>各软件独有部分（同步时各自保留，互不覆盖）：${extras.map((e) => `${esc(e.client)} ${esc(e.note)}`).join("；")}。</span></div>`
      : "";

    const helperNoteHtml =
      !isCloudMode(data) && helper.exists && !helper.in_git_repo
        ? `<div class="rule-sub-alert"><span>规则同步程序尚未上传至 GitHub</span>${actionErrBtn("rule", "sync-helper", "预览并上传")}</div>`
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
          ${!isCloudMode(data) && !src.in_git_repo ? `<button class="btn-outline" type="button" data-sync-kind="bundle" data-sync-id="all-local">全部上传至 GitHub</button>` : ""}
        </div>
        <div class="table-wrap">
          <table class="c-table">
            ${renderSpannerHeaders("规则文档", "最新版本", groups, "私有库")}
            <tbody>
              <tr class="is-clickable" data-detail-kind="rule" data-detail-id="global-rules">
                <td class="td-item">
                  <div class="item-title">全局协作规则</div>
                  <div class="item-desc">跨软件同步公共规则段落，保留各软件自己的独有内容</div>
                </td>
                <td class="td-ver">${fmtDateHtml(src.mtime)}</td>
                ${ruleRowCells}
                <td class="td-center group-sep">${src.in_git_repo ? checkMark() : isCloudMode(data) ? errMark("未上传") : actionErrBtn("rule", "global-rules", "未上传")}</td>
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

  function renderTasksExhibit(data) {
    const local = data.local_device;
    const remoteDevs = getRemoteDevices(data);
    const primaryLabel = isCloudMode(data) ? local.device.short_label || "Home Mac" : "本机 Mac";
    const workLabel = remoteDevs.length ? remoteDevs[0].device.display_name.replace("（示例预览）", "") : "Work Mac";

    const allAutos = local.automations || [];
    const recurringActive = allAutos.filter((a) => a.status === "ACTIVE" && !a.one_time);
    const activeCodex = recurringActive.filter((a) => a.agent === "codex").length;
    const activeAgy = recurringActive.filter((a) => a.agent === "antigravity").length;
    const activeWb = recurringActive.filter((a) => a.agent === "workbuddy").length;
    const activeMac = recurringActive.filter((a) => a.agent === "macos").length;
    const parts = [];
    if (activeCodex) parts.push(`Codex ${activeCodex} 项`);
    if (activeAgy) parts.push(`Antigravity ${activeAgy} 项`);
    if (activeWb) parts.push(`WorkBuddy ${activeWb} 项`);
    if (activeMac) parts.push(`macOS 后台 ${activeMac} 项`);
    const headline = `${primaryLabel} 共有 ${recurringActive.length} 项周期定时任务运行中（${parts.join("、")}）`;

    const agentOrder = { codex: 0, antigravity: 1, workbuddy: 2, macos: 3 };
    let rowsHtml = "";
    if (remoteDevs.length) {
      const rawDiffs = data.cross_device_diff.automation_diffs || [];
      const filteredDiffs = ui.showAllTasks
        ? rawDiffs
        : rawDiffs.filter(
            (row) => !row.one_time && Object.values(row.presence || {}).some((p) => p && p.status === "ACTIVE")
          );
      const diffs = [...filteredDiffs].sort(
        (a, b) => (agentOrder[a.agent] ?? 9) - (agentOrder[b.agent] ?? 9) || (a.short_name || "").localeCompare(b.short_name || "")
      );
      const rowParts = [];
      let lastAgent = null;
      for (const row of diffs) {
        const aLabel = row.agent_label || "Codex";
        if (aLabel !== lastAgent) {
          lastAgent = aLabel;
          rowParts.push(`<tr class="cat-row"><td colspan="5">${esc(aLabel)}</td></tr>`);
        }
        const lp = row.presence[local.device.id];
        const rp = row.presence[remoteDevs[0].device.id];
        const localStatus = !lp ? errMark("未配") : lp.status === "ACTIVE" ? checkMark() : errMark("暂停");
        const localTimeHtml = lp && lp.last_run_at ? fmtDateHtml(lp.last_run_at) : dashMark();
        const remoteCell = !rp
          ? errMark("未配")
          : rp.status === "ACTIVE"
          ? checkMark(fmtShortDay(rp.last_run_at))
          : errMark("暂停");

        rowParts.push(`
          <tr class="is-clickable" data-detail-kind="task" data-detail-id="${esc(row.id)}">
            <td class="td-item">
              <div class="item-title">${esc(row.short_name || row.name)}</div>
              <div class="item-desc">${esc(row.short_desc || row.category_label)}</div>
            </td>
            <td class="td-ver tnum">${esc(row.schedule_human || "—")}</td>
            <td class="td-center">${localStatus}</td>
            <td class="td-center">${localTimeHtml}</td>
            <td class="td-center group-sep">${remoteCell}</td>
          </tr>
        `);
      }
      rowsHtml = rowParts.join("");
    } else {
      const list = ui.showAllTasks ? allAutos : recurringActive;
      const sorted = [...list].sort(
        (a, b) =>
          (agentOrder[a.agent] ?? 9) - (agentOrder[b.agent] ?? 9) ||
          (a.status === "ACTIVE" ? 0 : 1) - (b.status === "ACTIVE" ? 0 : 1)
      );
      const rowParts = [];
      let lastAgent = null;
      for (const a of sorted) {
        const aLabel = a.agent_label || "Codex";
        if (aLabel !== lastAgent) {
          lastAgent = aLabel;
          rowParts.push(`<tr class="cat-row"><td colspan="5">${esc(aLabel)}</td></tr>`);
        }
        const localStatus = a.status === "ACTIVE" ? checkMark() : errMark("暂停");
        const localTimeHtml = a.last_run_at ? fmtDateHtml(a.last_run_at) : dashMark();
        rowParts.push(`
          <tr class="is-clickable" data-detail-kind="task" data-detail-id="${esc(a.id)}">
            <td class="td-item">
              <div class="item-title">${esc(a.short_name || a.name)}</div>
              <div class="item-desc">${esc(a.short_desc || a.category_label)}</div>
            </td>
            <td class="td-ver tnum">${esc(a.schedule_human)}</td>
            <td class="td-center">${localStatus}</td>
            <td class="td-center">${localTimeHtml}</td>
            <td class="td-center group-sep">${dashMark()}</td>
          </tr>
        `);
      }
      rowsHtml = rowParts.join("");
    }

    return `
      <section>
        <div class="exhibit-head">
          <div>
            <h1 class="action-title">${esc(headline)}</h1>
            <div class="legend">
              <span class="legend-item"><span class="mark mark-ok">${SVG_CHECK}</span>运行中</span>
              <span class="legend-item"><span class="mark mark-err">${SVG_CROSS}</span>已暂停或未配置</span>
              <span class="legend-item"><span class="mark-dash">—</span>未接入</span>
            </div>
          </div>
        </div>
        <div class="table-wrap">
          <table class="c-table">
            <thead>
              <tr class="tier-1">
                <th class="th-left" rowspan="2">定时任务</th>
                <th class="th-left" rowspan="2">周期</th>
                <th class="th-group" colspan="2"><span class="spanner">${esc(primaryLabel)}</span></th>
                <th class="th-group group-sep"><span class="spanner ${remoteDevs.length ? "" : "is-inactive"}">${esc(workLabel)}</span></th>
              </tr>
              <tr class="tier-2">
                <th>状态</th>
                <th>上次运行</th>
                <th class="group-sep">状态</th>
              </tr>
            </thead>
            <tbody>${rowsHtml || '<tr><td colspan="5" class="loading">暂无任务</td></tr>'}</tbody>
          </table>
        </div>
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

  async function openSyncPlanModal(kind, id) {
    elModalTitle.textContent = "确认上传到 GitHub";
    elModalBody.innerHTML = '<div class="loading">正在生成改动预览…</div>';
    elModal.hidden = false;
    document.body.classList.add("modal-open");
    try {
      const res = await fetch(`/api/sync-plan?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { plan } = await res.json();
      elModalTitle.textContent = plan.title;

      const diffHtml =
        plan.diff_preview && plan.diff_preview.length
          ? `<pre class="json-pre" style="margin-bottom:14px">${esc(plan.diff_preview.join("\n"))}</pre>`
          : "";

      elModalBody.innerHTML = `
        <div class="plan-box">
          <div class="detail-meta">
            <span>目标：${esc(plan.target)}</span>
          </div>
          <p>${esc(plan.summary)}</p>
          <div class="plan-files">${plan.files.map((f) => esc(f)).join("<br>")}</div>
          <ul>${plan.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>
          ${diffHtml}
          <div id="plan-msg" class="plan-msg" hidden></div>
          <div class="plan-actions">
            <button id="btn-plan-cancel" class="btn-outline" type="button">取消</button>
            ${
              plan.read_only_plan
                ? ""
                : `<button id="btn-plan-confirm" class="btn-navy" type="button">${esc(plan.action_label)}</button>`
            }
          </div>
        </div>
      `;

      document.getElementById("btn-plan-cancel")?.addEventListener("click", closeModal);
      const btnConfirm = document.getElementById("btn-plan-confirm");
      if (btnConfirm) {
        btnConfirm.addEventListener("click", async () => {
          btnConfirm.disabled = true;
          btnConfirm.textContent = "正在推送…";
          const elMsg = document.getElementById("plan-msg");
          try {
            const r = await fetch("/api/sync-action", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Agent-Sync-Confirm": "1",
              },
              body: JSON.stringify({ kind, id, confirmed: true }),
            });
            const out = await r.json();
            if (!r.ok || !out.ok) {
              throw new Error(out.error || `HTTP ${r.status}`);
            }
            elMsg.textContent = out.message || "已推送到 GitHub";
            elMsg.classList.add("is-ok");
            elMsg.hidden = false;
            await load();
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

    if (isCloudMode(data)) {
      const srcLabel = data.data_source === "github_live" ? "GitHub 私有库实时同步" : "云端脱敏快照";
      elFooterSource.textContent = `来源：${srcLabel}（${fmtDate(data.generated_at)}）`;
    } else {
      elFooterSource.textContent = `来源：本机实时只读扫描（${fmtDate(data.generated_at)}）`;
    }
    if (elBtnLogout) {
      elBtnLogout.hidden = !data.auth_enabled;
    }

    renderNav(data);

    let html = "";
    if (ui.activeTab === "skills") html = renderSkillsExhibit(data);
    else if (ui.activeTab === "rules") html = renderRulesExhibit(data);
    else html = renderTasksExhibit(data);

    elApp.innerHTML = html;

    // Clicking "× 未上传" / "× 未开启" opens explicit upload confirmation preview (never pushes without click!)
    elApp.querySelectorAll("[data-sync-kind]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openSyncPlanModal(btn.getAttribute("data-sync-kind"), btn.getAttribute("data-sync-id"));
      });
    });

    // Clicking any row opens readable Markdown detail view
    elApp.querySelectorAll("[data-detail-kind]").forEach((row) => {
      row.addEventListener("click", () => {
        openDetailModal(row.getAttribute("data-detail-kind"), row.getAttribute("data-detail-id"));
      });
    });
  }

  elBtnOnboard.addEventListener("click", openOnboardModal);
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

  load();
})();
