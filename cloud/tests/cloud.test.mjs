import assert from "node:assert/strict";
import test from "node:test";

import {
  clearSessionCookie,
  isAuthenticated,
  isAuthEnabled,
  issueSessionCookie,
  signSessionToken,
  verifyPasscode,
  verifySessionToken,
} from "../api/_lib/auth.mjs";
import {
  buildMergedCloudState,
  classifySkillCategory,
  computeSkillDirHash,
  formatScheduleHuman,
  loadCloudBoard,
  toShanghaiIso,
} from "../api/_lib/github-live.mjs";
import stateHandler from "../api/state.mjs";
import detailHandler from "../api/detail.mjs";
import authHandler from "../api/auth.mjs";

function mockRes() {
  const headers = {};
  let body = "";
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(chunk = "") {
      body += chunk;
    },
    json() {
      return JSON.parse(body || "{}");
    },
  };
}

test("passcode auth blocks unauthenticated API calls and accepts valid session cookie", async () => {
  const prevPass = process.env.BOARD_PASSCODE;
  const prevSecret = process.env.SESSION_SECRET;
  const prevToken = process.env.GITHUB_READ_TOKEN;
  try {
    process.env.BOARD_PASSCODE = "test-pass-9876";
    process.env.SESSION_SECRET = "unit-test-secret";
    delete process.env.GITHUB_READ_TOKEN;

    assert.equal(isAuthEnabled(), true);
    assert.equal(verifyPasscode("wrong"), false);
    assert.equal(verifyPasscode("test-pass-9876"), true);

    // 1. Unauthenticated /api/state -> 401
    const r1 = mockRes();
    await stateHandler({ method: "GET", url: "/api/state", headers: {} }, r1);
    assert.equal(r1.statusCode, 401);
    assert.equal(r1.json().auth_required, true);

    // 2. Unauthenticated /api/detail -> 401
    const r2 = mockRes();
    await detailHandler({ method: "GET", url: "/api/detail?kind=skill&id=mckinsey-design", headers: {} }, r2);
    assert.equal(r2.statusCode, 401);

    // 3. Wrong passcode login -> 401
    const rBad = mockRes();
    await authHandler({ method: "POST", headers: {}, body: { passcode: "nope" } }, rBad);
    assert.equal(rBad.statusCode, 401);

    // 4. Valid passcode login -> 200 + HttpOnly cookie
    const rLogin = mockRes();
    await authHandler({ method: "POST", headers: {}, body: { passcode: "test-pass-9876" } }, rLogin);
    assert.equal(rLogin.statusCode, 200);
    const cookieHeader = rLogin.headers["set-cookie"];
    assert.ok(cookieHeader && cookieHeader.includes("agent_sync_session="));
    assert.ok(cookieHeader.includes("HttpOnly"));

    const cookiePair = cookieHeader.split(";")[0];

    // 5. Tampered cookie rejected
    assert.equal(verifySessionToken(signSessionToken() + "x"), false);
    assert.equal(isAuthenticated({ headers: { cookie: `${cookiePair}tampered` } }), false);

    // 6. Valid cookie unlocks /api/state and /api/detail
    const rState = mockRes();
    await stateHandler({ method: "GET", url: "/api/state", headers: { cookie: cookiePair } }, rState);
    assert.equal(rState.statusCode, 200);
    const payload = rState.json();
    assert.equal(payload.runtime_mode, "cloud");
    assert.equal(payload.auth_enabled, true);
    assert.ok(Array.isArray(payload.cross_device_diff.unified_skills));
    const sharedSkills = payload.cross_device_diff.unified_skills.filter(
      (s) => s.scope !== "work_only" && s.category !== "ant_work" && s.category_label !== "蚂蚁专属"
    );
    assert.equal(sharedSkills.length, 5);

    const rDetail = mockRes();
    await detailHandler(
      { method: "GET", url: "/api/detail?kind=skill&id=mckinsey-design", headers: { cookie: cookiePair } },
      rDetail
    );
    assert.equal(rDetail.statusCode, 200);
    assert.equal(rDetail.json().detail.title, "mckinsey-design");

    // 7. Logout clears cookie
    const rOut = mockRes();
    clearSessionCookie({ headers: {} }, rOut);
    assert.ok(rOut.headers["set-cookie"].includes("Max-Age=0"));
  } finally {
    if (prevPass === undefined) delete process.env.BOARD_PASSCODE;
    else process.env.BOARD_PASSCODE = prevPass;
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
    if (prevToken === undefined) delete process.env.GITHUB_READ_TOKEN;
    else process.env.GITHUB_READ_TOKEN = prevToken;
  }
});

test("buildMergedCloudState merges Home Mac + Work Mac exclusive skills and Shanghai time", async () => {
  assert.equal(toShanghaiIso("2026-12-08T15:32:00Z"), "2026-12-08T23:32:00+08:00");
  assert.deepEqual(classifySkillCategory("mckinsey-charts", "麦肯锡图表"), ["visual", "视觉与图表"]);
  assert.equal(formatScheduleHuman("CRON_TZ=Asia/Shanghai 30 10 * * 1-5"), "工作日 10:30");
  assert.equal(formatScheduleHuman("0 16 * * 1"), "每周一 16:00");
  assert.equal(formatScheduleHuman("0 9 * * *"), "每天 09:00");
  assert.equal(formatScheduleHuman("30 10,13,17 * * 1-5"), "工作日 10:30 / 13:30 / 17:30");
  assert.equal(formatScheduleHuman("0 12 * * 6"), "每周六 12:00");
  assert.equal(formatScheduleHuman("30 7-13 * * *"), "每天 07:30–13:30 每小时");
  assert.equal(formatScheduleHuman("*/15 * * * *"), "每 15 分钟");
  assert.equal(formatScheduleHuman("每周日、周一、周二、周三、周四、周五、周六 23:45"), "每天 23:45");

  const mainSkills = new Map([
    [
      "mckinsey-design",
      {
        name: "mckinsey-design",
        description: "麦肯锡规范",
        category: "visual",
        category_label: "视觉与图表",
        github_at: "2026-12-08T23:32:00+08:00",
        content_sha_short: "aaaa111122",
      },
    ],
  ]);

  const merged = buildMergedCloudState({
    repoName: "example/repo",
    mainCommit: { sha: "8f50745", at: "2026-12-08T23:32:00+08:00" },
    mainSkills,
    mainRulesMd: "- 默认用简体中文并沿用 plain-speak 规范\n- 执行请求持续完成\n",
    mainRulesAt: "2026-12-08T23:30:00+08:00",
    ledgerDevices: [
      {
        device: { id: "work-mac", display_name: "Work Mac", platform: "macOS" },
        rules: { source_sha256_short: "1234567890ab", apps: { codex: true, antigravity: true } },
        skills: [
          {
            name: "mckinsey-charts",
            description: "公司电脑麦肯锡图表",
            content_sha_short: "bbbb222233",
            mtime: "2026-12-08T16:00:00Z",
            github_synced: false,
            apps: ["codex", "antigravity"],
          },
        ],
        automations: [
          {
            id: "work-sync",
            agent: "codex",
            short_name: "同步公司技能",
            short_desc: "每天同步工作电脑配置",
            status: "ACTIVE",
            schedule_human: "每天 09:00",
          },
        ],
      },
      {
        device: { id: "lukedemacbook-air", display_name: "Luke的MacBook Air", platform: "macOS" },
        clients: [
          { id: "codex", name: "Codex", installed: true, rules_status: "synced" },
          { id: "antigravity", name: "Antigravity", installed: true, rules_status: "synced" },
        ],
        rules: { source_sha256_short: "1234567890ab", all_installed_targets_synced: true },
        skills: [
          {
            name: "mckinsey-design",
            description: "麦肯锡规范",
            content_sha_short: "aaaa111122",
            mtime: "2026-12-08T15:32:00Z",
            github_synced: true,
            apps: ["codex", "antigravity"],
          },
        ],
        automations: [],
      },
    ],
    fallbackBundle: null,
  });

  // Home Mac sorted first, Work Mac second
  assert.equal(merged.devices.length, 2);
  assert.equal(merged.devices[0].device.short_label, "Home Mac");
  assert.equal(merged.devices[1].device.short_label, "Work Mac");
  // Unified skills contains both shared and Work Mac exclusive skill
  const names = merged.cross_device_diff.unified_skills.map((s) => s.name);
  assert.deepEqual(names, ["mckinsey-charts", "mckinsey-design"]);
  const chartSkill = merged.cross_device_diff.unified_skills.find((s) => s.name === "mckinsey-charts");
  assert.equal(chartSkill.github_synced, false);
  assert.equal(chartSkill.by_device["work-mac"].mtime, "2026-12-09T00:00:00+08:00");
  // Automation diff uses `presence` map expected by app.js
  assert.equal(merged.cross_device_diff.automation_diffs[0].presence["work-mac"].status, "ACTIVE");

  // Also test origin/main baseline wins over stale Home Mac & work_only skills stay tagged
  const staleHomeMerged = buildMergedCloudState({
    repoName: "example/repo",
    mainCommit: { sha: "8716c2f", at: "2026-12-09T11:14:29+08:00" },
    mainSkills: new Map([
      [
        "mckinsey-design",
        {
          name: "mckinsey-design",
          description: "麦肯锡规范",
          category: "visual",
          category_label: "视觉与图表",
          github_at: "2026-12-09T11:14:29+08:00",
          content_sha_short: "97dde2a8de",
        },
      ],
    ]),
    mainRulesMd: "- 最新远端规则\n",
    mainRulesAt: "2026-12-09T11:14:00+08:00",
    ledgerDevices: [
      {
        device: { id: "lukedemacbook-air", display_name: "Home Mac", platform: "macOS" },
        clients: [{ id: "codex", name: "Codex", installed: true, rules_status: "synced" }],
        rules: { source_sha256_short: "oldrules1234", source_mtime: "2026-12-08T20:00:00+08:00", source_in_git_repo: true },
        skills: [
          {
            name: "mckinsey-design",
            content_sha_short: "oldsha0000",
            mtime: "2026-12-08T23:32:00+08:00",
            github_synced: true,
            apps: ["codex"],
          },
        ],
        automations: [],
      },
      {
        device: { id: "lukes-work-mac", display_name: "Work Mac", platform: "macOS" },
        clients: [{ id: "codex", name: "Codex", installed: true, rules_status: "synced" }],
        rules: { source_sha256_short: "newrules5678", source_mtime: "2026-12-09T11:14:00+08:00", source_in_git_repo: true },
        skills: [
          {
            name: "mckinsey-design",
            content_sha_short: "97dde2a8de",
            mtime: "2026-12-09T11:14:29+08:00",
            github_synced: true,
            apps: ["codex"],
          },
          {
            name: "antlog-skill",
            description: "埋点助手",
            category: "ant_work",
            category_label: "蚂蚁专属",
            scope: "work_only",
            content_sha_short: "e5ecefa6f2",
            mtime: "2026-07-20T10:36:15+08:00",
            github_synced: false,
            apps: ["codex"],
          },
        ],
        automations: [],
      },
    ],
    fallbackBundle: null,
  });

  const mdBaseline = staleHomeMerged.cross_device_diff.unified_skills.find((s) => s.name === "mckinsey-design");
  assert.equal(mdBaseline.canonical_sha_short, "97dde2a8de");
  assert.equal(mdBaseline.canonical_source, "origin/main");
  const antOnly = staleHomeMerged.cross_device_diff.unified_skills.find((s) => s.name === "antlog-skill");
  assert.equal(antOnly.scope, "work_only");
  assert.equal(antOnly.category, "ant_work");
  assert.equal(antOnly.category_label, "蚂蚁专属");

  // Verify multi-file hash matches Python's codepoint Path.parts sort (SKILL.md before assets/template.html)
  const h1 = computeSkillDirHash([
    { rel: "assets/template.html", buf: Buffer.from("<html/>") },
    { rel: "SKILL.md", buf: Buffer.from("# skill") },
  ]);
  const h2 = computeSkillDirHash([
    { rel: "SKILL.md", buf: Buffer.from("# skill") },
    { rel: "assets/template.html", buf: Buffer.from("<html/>") },
  ]);
  assert.equal(h1, h2);
  // Specifically ensure SKILL.md hashed before assets/template.html (ASCII 'S' < 'a')
  const cryptoMod = await import("node:crypto");
  const expectedH = cryptoMod.default
    .createHash("sha256")
    .update(Buffer.from("SKILL.md"))
    .update(Buffer.from([0]))
    .update(Buffer.from("# skill"))
    .update(Buffer.from([0]))
    .update(Buffer.from("assets/template.html"))
    .update(Buffer.from([0]))
    .update(Buffer.from("<html/>"))
    .update(Buffer.from([0]))
    .digest("hex")
    .slice(0, 10);
  assert.equal(h1, expectedH);

  // Verify dynamic ToC onboarding prompt uses standalone helper instead of cloning board repo
  assert.ok(merged.onboard_prompt.includes("helper/install_helper.py"));
  assert.ok(merged.onboard_prompt.includes("无需克隆看板网页源码"));

  // Test device-ahead unpushed edit on existing shared skill & global rules overrides origin/main baseline
  const aheadMerged = buildMergedCloudState({
    repoName: "example/repo",
    mainCommit: { sha: "8716c2f", at: "2026-12-09T11:14:29+08:00" },
    mainSkills: new Map([
      [
        "mckinsey-design",
        {
          name: "mckinsey-design",
          description: "麦肯锡规范",
          category: "visual",
          category_label: "视觉与图表",
          github_at: "2026-12-09T11:14:29+08:00",
          content_sha_short: "97dde2a8de",
        },
      ],
    ]),
    mainRulesMd: "- 远端旧版规则\n",
    mainRulesAt: "2026-12-09T11:14:00+08:00",
    ledgerDevices: [
      {
        device: { id: "lukedemacbook-air", display_name: "Home Mac", platform: "macOS" },
        clients: [{ id: "codex", name: "Codex", installed: true, rules_status: "synced" }],
        rules: { source_sha256_short: "oldrules1234", source_mtime: "2026-12-09T11:14:00+08:00", source_in_git_repo: true },
        skills: [
          {
            name: "mckinsey-design",
            content_sha_short: "97dde2a8de",
            mtime: "2026-12-09T11:14:29+08:00",
            github_synced: true,
            apps: ["codex"],
          },
        ],
        automations: [],
      },
      {
        device: { id: "lukes-work-mac", display_name: "Work Mac", platform: "macOS" },
        clients: [{ id: "codex", name: "Codex", installed: true, rules_status: "synced" }],
        rules: { source_sha256_short: "aheadrules99", source_mtime: "2026-12-09T16:30:00+08:00", source_in_git_repo: false },
        skills: [
          {
            name: "mckinsey-design",
            content_sha_short: "aheadsha99",
            mtime: "2026-12-09T16:30:00+08:00",
            github_synced: false,
            apps: ["codex"],
          },
        ],
        automations: [],
      },
    ],
    fallbackBundle: null,
  });

  const aheadSkill = aheadMerged.cross_device_diff.unified_skills.find((s) => s.name === "mckinsey-design");
  assert.equal(aheadSkill.canonical_source, "device_ahead");
  assert.equal(aheadSkill.canonical_sha_short, "aheadsha99");
  assert.equal(aheadSkill.github_synced, false);
  assert.equal(aheadMerged.cross_device_diff.rules_baseline.canonical_source, "device_ahead");
  assert.equal(aheadMerged.cross_device_diff.rules_baseline.canonical_sha_short, "aheadrules99");

  // Also test fallback snapshot loader cleanly
  delete process.env.GITHUB_READ_TOKEN;
  const loaded = await loadCloudBoard();
  assert.equal(loaded.state.data_source, "cloud_snapshot");
});

test("public frontend includes auto-refresh, current-device column highlight, and local helper bridge", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const cloudPub = path.resolve(process.cwd(), "public");
  const rootPub = path.resolve(process.cwd(), "../public");

  for (const name of ["app.js", "styles.css", "index.html", "favicon.svg"]) {
    const a = fs.readFileSync(path.join(rootPub, name), "utf8");
    const b = fs.readFileSync(path.join(cloudPub, name), "utf8");
    assert.equal(a, b, `public/${name} and cloud/public/${name} must stay in sync`);
  }

  const indexHtml = fs.readFileSync(path.join(cloudPub, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(cloudPub, "app.js"), "utf8");
  const stylesCss = fs.readFileSync(path.join(cloudPub, "styles.css"), "utf8");
  assert.ok(indexHtml.includes("sticky-chrome"));
  assert.ok(indexHtml.includes('href="/favicon.svg"'));
  assert.ok(indexHtml.includes("btn-helper-status"));
  assert.ok(indexHtml.indexOf("btn-logout") < indexHtml.indexOf("<main"));
  assert.ok(stylesCss.includes("position: sticky"));
  assert.ok(indexHtml.includes("sync-toast"));
  assert.ok(appJs.includes("visibilitychange"));
  assert.ok(appJs.includes("127.0.0.1:4392"));
  assert.ok(appJs.includes("/apply-action"));
  assert.ok(appJs.includes("sync-inline-busy"));
  assert.ok(appJs.includes("td-action"));
  assert.ok(!appJs.includes("openSyncPlanModal"), "clicking sync cells should sync directly without preview modal");
  assert.ok(appJs.includes('class="td-item is-clickable-item"'), "detail modal should only open from item title cell, not status cells");
  assert.ok(appJs.includes("data-sync-action"));
  assert.ok(appJs.includes("data-task-device-tab"));
  assert.ok(appJs.includes("is-current-col"));
  assert.ok(stylesCss.includes("is-current-col"));
  assert.ok(stylesCss.includes(".sync-spinner"));
  assert.ok(stylesCss.includes(".sync-toast"));
  assert.ok(stylesCss.includes(".device-tabs"));
  assert.ok(!appJs.includes("codex-workbuddy-skills"), "must not leak private repo name in public static JS");
});
