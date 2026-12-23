import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { clearSessionCookie, isAuthenticated, isAuthEnabled, signSessionToken, verifyPasscode, verifySessionToken } from "../api/_lib/auth.mjs";
import { buildMergedCloudState, classifySkillCategory, computeSkillDirHash, toShanghaiIso } from "../api/_lib/github-live.mjs";
import { buildPublicPrompts } from "../api/_lib/demo-data.mjs";
import stateHandler from "../api/state.mjs";
import detailHandler from "../api/detail.mjs";
import authHandler from "../api/auth.mjs";
import healthHandler from "../api/health.mjs";
import feedbackHandler, { buildFeishuPayload, buildGitHubIssuePayload, deliverFeedback, resetRateLimiterForTests } from "../api/feedback.mjs";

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

test("public V1 defaults to zero-login interactive demo with dynamic request origin", async () => {
  const prevPass = process.env.BOARD_PASSCODE;
  const prevToken = process.env.GITHUB_READ_TOKEN;
  const prevRepo = process.env.GITHUB_REPO;
  try {
    delete process.env.BOARD_PASSCODE;
    delete process.env.GITHUB_READ_TOKEN;
    delete process.env.GITHUB_REPO;

    const rState = mockRes();
    await stateHandler(
      { method: "GET", url: "/api/state", headers: { host: "sync.example.com", "x-forwarded-proto": "https" } },
      rState
    );
    assert.equal(rState.statusCode, 200);
    const payload = rState.json();
    assert.equal(payload.is_demo, true);
    assert.equal(payload.auth_enabled, false);
    assert.equal(payload.board_origin, "https://sync.example.com");
    assert.ok(payload.prompts.install_single.includes("https://sync.example.com/install/install.py"));
    assert.ok(payload.prompts.install_single.includes("覆盖升级"));
    assert.ok(payload.prompts.install_single.includes("保持跨端连接"));

    const localOnlyDemo = payload.cross_device_diff.unified_skills.find((s) => s.scope === "local_only");
    assert.ok(localOnlyDemo, "demo must showcase automatic local-only sensitive skill protection");
    assert.equal(localOnlyDemo.sensitivity.auto_detected, true);

    const rDetail = mockRes();
    await detailHandler(
      { method: "GET", url: "/api/detail?kind=skill&id=internal-deploy-helper", headers: { host: "sync.example.com" } },
      rDetail
    );
    assert.equal(rDetail.statusCode, 200);
    assert.equal(rDetail.json().detail.scope, "local_only");
  } finally {
    if (prevPass !== undefined) process.env.BOARD_PASSCODE = prevPass;
    if (prevToken !== undefined) process.env.GITHUB_READ_TOKEN = prevToken;
    if (prevRepo !== undefined) process.env.GITHUB_REPO = prevRepo;
  }
});

test("optional passcode auth still protects private self-hosted deployments", async () => {
  const prevPass = process.env.BOARD_PASSCODE;
  const prevSecret = process.env.SESSION_SECRET;
  try {
    process.env.BOARD_PASSCODE = "test-pass-9876";
    process.env.SESSION_SECRET = "unit-test-secret";

    assert.equal(isAuthEnabled(), true);
    assert.equal(verifyPasscode("wrong"), false);
    assert.equal(verifyPasscode("test-pass-9876"), true);

    const r1 = mockRes();
    await stateHandler({ method: "GET", url: "/api/state", headers: {} }, r1);
    assert.equal(r1.statusCode, 401);

    const rLogin = mockRes();
    await authHandler({ method: "POST", headers: {}, body: { passcode: "test-pass-9876" } }, rLogin);
    assert.equal(rLogin.statusCode, 200);
    const cookiePair = rLogin.headers["set-cookie"].split(";")[0];
    assert.equal(verifySessionToken(signSessionToken() + "x"), false);
    assert.equal(isAuthenticated({ headers: { cookie: `${cookiePair}tampered` } }), false);

    const rState = mockRes();
    await stateHandler({ method: "GET", url: "/api/state", headers: { cookie: cookiePair } }, rState);
    assert.equal(rState.statusCode, 200);

    const rOut = mockRes();
    clearSessionCookie({ headers: {} }, rOut);
    assert.ok(rOut.headers["set-cookie"].includes("Max-Age=0"));
  } finally {
    if (prevPass === undefined) delete process.env.BOARD_PASSCODE;
    else process.env.BOARD_PASSCODE = prevPass;
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
  }
});

test("buildMergedCloudState merges multi-device skills and respects local_only without company hardcoding", () => {
  assert.equal(toShanghaiIso("2026-12-08T15:32:00Z"), "2026-12-08T23:32:00+08:00");
  assert.deepEqual(classifySkillCategory("ui-chart-kit", "数据看板图表"), ["visual", "视觉与设计"]);

  const h1 = computeSkillDirHash([
    { rel: "assets/a.html", buf: Buffer.from("<html/>") },
    { rel: "SKILL.md", buf: Buffer.from("# skill") },
  ]);
  const h2 = computeSkillDirHash([
    { rel: "SKILL.md", buf: Buffer.from("# skill") },
    { rel: "assets/a.html", buf: Buffer.from("<html/>") },
  ]);
  assert.equal(h1, h2);

  const mainSkills = new Map([
    [
      "ui-design",
      {
        name: "ui-design",
        description: "设计规范",
        category: "visual",
        category_label: "视觉与设计",
        github_at: "2026-12-10T09:00:00+08:00",
        content_sha_short: "aaaa111122",
      },
    ],
  ]);

  const merged = buildMergedCloudState({
    repoName: "alice/agent-sync-data",
    mainCommit: { sha: "abc1234", at: "2026-12-10T09:00:00+08:00" },
    mainSkills,
    mainRulesMd: "- 默认简洁中文\n",
    mainRulesAt: "2026-12-10T08:00:00+08:00",
    ledgerDevices: [
      {
        device: { id: "home-mac", display_name: "Personal Mac" },
        clients: [{ id: "claude_code", name: "Claude Code", installed: true, rules_status: "synced" }],
        skills: [
          {
            name: "ui-design",
            content_sha_short: "aaaa111122",
            mtime: "2026-12-10T09:00:00+08:00",
            github_synced: true,
            mounts: { claude_code: "symlink_ok" },
          },
        ],
        automations: [],
      },
      {
        device: { id: "work-mac", display_name: "Work Mac" },
        clients: [{ id: "cursor", name: "Cursor", installed: true, rules_status: "synced" }],
        skills: [
          {
            name: "internal-ops",
            description: "内部运维助手",
            scope: "local_only",
            sensitivity: { local_only: true, auto_detected: true, reasons: ["internal_network"], reason_summary: "包含内网域名" },
            content_sha_short: "bbbb222233",
            mtime: "2026-12-10T10:00:00+08:00",
            github_synced: false,
            mounts: { cursor: "symlink_ok" },
          },
        ],
        automations: [],
      },
    ],
  });

  const internal = merged.cross_device_diff.unified_skills.find((s) => s.name === "internal-ops");
  assert.equal(internal.scope, "local_only");
  assert.equal(internal.category_label, "仅本机保留");
  assert.equal(internal.github_synced, false);
});

test("zero-login feedback API validates input, protects contact privacy on public GitHub, and signs Feishu cards", async () => {
  resetRateLimiterForTests();

  // 1. Feishu signing & payload format
  const fp = buildFeishuPayload({
    category: "bug",
    message: "Safari 打开提示连不上本机",
    contact: "alice@example.com",
    diagnostics: { os: "macOS", browser: "Safari 18" },
    secret: "feishu-test-secret",
    timestampSec: 1700000000,
  });
  assert.equal(fp.msg_type, "interactive");
  assert.ok(fp.sign && fp.timestamp === "1700000000");
  assert.ok(JSON.stringify(fp).includes("alice@example.com"));

  // 2. GitHub public issue MUST omit raw user contact info!
  const ghPub = buildGitHubIssuePayload({
    category: "feature",
    message: "希望支持 Windows 自动启动",
    hasContact: true,
    contact: "wx_private_id_123",
    diagnostics: { os: "Windows", browser: "Chrome 131" },
    isPrivateRepo: false,
  });
  assert.ok(!ghPub.body.includes("wx_private_id_123"), "contact info must NEVER leak into public GitHub issues");
  assert.ok(ghPub.labels.includes("enhancement"));

  // 3. Dual delivery via mocked fetch
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ code: 0, id: 1 }) };
  };
  const deliv = await deliverFeedback(
    { category: "adapter", message: "希望适配新 Agent", contact: "bob@example.com", diagnostics: { os: "macOS" } },
    {
      fetchImpl: mockFetch,
      env: {
        FEISHU_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
        FEISHU_WEBHOOK_SECRET: "sec123",
        FEEDBACK_GITHUB_REPO: "owner/agent-sync",
        FEEDBACK_GITHUB_TOKEN: "test-token",
      },
    }
  );
  assert.deepEqual(deliv.delivered, ["feishu", "github_issue"]);
  assert.equal(calls.length, 2);

  // 4. Handler rejects short text, blocks bad origin, allows localhost CORS, drops honeypot silently
  const rOpt = mockRes();
  await feedbackHandler({ method: "OPTIONS", headers: { origin: "http://127.0.0.1:4392" } }, rOpt);
  assert.equal(rOpt.statusCode, 204);
  assert.equal(rOpt.headers["access-control-allow-origin"], "http://127.0.0.1:4392");

  const rBadOrigin = mockRes();
  await feedbackHandler(
    { method: "POST", headers: { origin: "https://evil.example.net", host: "agent-sync-board.vercel.app" }, body: { message: "hello" } },
    rBadOrigin
  );
  assert.equal(rBadOrigin.statusCode, 403);

  const rShort = mockRes();
  await feedbackHandler({ method: "POST", headers: { host: "agent-sync-board.vercel.app" }, body: { message: "a" } }, rShort);
  assert.equal(rShort.statusCode, 400);

  const rBot = mockRes();
  await feedbackHandler(
    { method: "POST", headers: { host: "agent-sync-board.vercel.app" }, body: { message: "buy spam", website: "http://spam" } },
    rBot
  );
  assert.equal(rBot.statusCode, 200);
});

test("public assets and install scripts stay synced and free of personal leaks or wildcard CORS", () => {
  const rootDir = path.resolve(process.cwd(), "..");
  const cloudPub = path.resolve(process.cwd(), "public");
  const rootPub = path.resolve(rootDir, "public");

  for (const name of ["app.js", "styles.css", "index.html", "favicon.svg"]) {
    assert.equal(
      fs.readFileSync(path.join(rootPub, name), "utf8"),
      fs.readFileSync(path.join(cloudPub, name), "utf8"),
      `public/${name} and cloud/public/${name} must match`
    );
  }

  for (const [src, dst] of [
    ["helper/install_helper.py", "install/install.py"],
    ["helper/agent_sync_helper.py", "install/agent_sync_helper.py"],
    ["helper/uninstall_helper.py", "install/uninstall.py"],
  ]) {
    assert.equal(
      fs.readFileSync(path.join(rootDir, src), "utf8"),
      fs.readFileSync(path.join(cloudPub, dst), "utf8"),
      `${src} and cloud/public/${dst} must match`
    );
  }

  const helperPy = fs.readFileSync(path.join(cloudPub, "install/agent_sync_helper.py"), "utf8");
  assert.ok(!/endswith\(\s*["']\.vercel\.app["']\s*\)/.test(helperPy), "must not allow wildcard *.vercel.app CORS");
  assert.ok(helperPy.includes("X-Agent-Sync-Token"), "must protect helper writes with token");

  const appJs = fs.readFileSync(path.join(cloudPub, "app.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(cloudPub, "index.html"), "utf8");
  const stylesCss = fs.readFileSync(path.join(cloudPub, "styles.css"), "utf8");
  assert.ok(appJs.includes("openFeedbackModal"));
  assert.ok(appJs.includes("tier-single"));
  assert.ok(appJs.includes("openCrossDeviceModal"));
  assert.ok(appJs.includes("openRuleMergeModal"));
  assert.ok(appJs.includes("ackRulesAlert"));
  assert.ok(appJs.includes("nav-bubble"));
  assert.ok(appJs.includes("DIRECT_SYNC_ACTIONS"));
  assert.ok(appJs.includes("showToast"));
  assert.ok(appJs.includes("同步到 GitHub"));
  assert.ok(appJs.includes("isLocalHostOrigin ? window.location.origin : DEFAULT_HELPER_BASE"));
  assert.ok(appJs.includes("agent_sync_theme"));
  assert.match(indexHtml, /id="btn-theme"[^>]*data-menu="appearance"[^>]*aria-label="外观"/);
  assert.match(indexHtml, /id="btn-feedback"[^>]*data-action="feedback"[^>]*aria-label="反馈"/);
  assert.doesNotMatch(indexHtml + appJs, /btn-more/);
  assert.ok(stylesCss.includes(':root[data-theme="dark"]'));
});

test("the tab keeps its own contrast while the same header mark follows the page theme", () => {
  const html = fs.readFileSync("public/index.html", "utf8");
  const icon = fs.readFileSync("public/favicon.svg", "utf8");
  assert.match(html, /<link rel="icon"[^>]+href="\/favicon\.svg\?v=frequency-\d+"/);
  assert.doesNotMatch(icon, /prefers-color-scheme|currentColor/);
  assert.match(icon, /<rect [^>]*fill="#fff"/);
  const mark = icon.match(/<path fill="#151618" d="([^"]+)"/)?.[1];
  assert.ok(mark);
  assert.equal(html.match(/<svg class="logo sync"[^>]*fill="currentColor"[^>]*>\s*<path d="([^"]+)"/)?.[1], mark);
});

test("both entry routes serve the app and upgrade prompts target the published helper", () => {
  const { rewrites } = JSON.parse(fs.readFileSync("vercel.json", "utf8"));
  for (const route of ["/board", "/start"]) {
    assert.equal(rewrites.find((rule) => rule.source === route)?.destination, "/index.html");
  }
  const helper = fs.readFileSync("public/install/agent_sync_helper.py", "utf8");
  const version = helper.match(/^HELPER_VERSION = "(\d+\.\d+\.\d+)"$/m)?.[1];
  assert.ok(version);
  const app = fs.readFileSync("public/app.js", "utf8");
  assert.equal(app.match(/const HELPER_RELEASE = "([^"]+)"/)?.[1], version);
  const demo = fs.readFileSync("api/_lib/demo-data.mjs", "utf8");
  assert.equal(demo.match(/export const HELPER_RELEASE = "([^"]+)"/)?.[1], version);
  const html = fs.readFileSync("public/index.html", "utf8");
  assert.match(html, /\/styles\.css\?v=27/);
  assert.match(html, /\/app\.js\?v=34/);
});

test("skill tags are dismissible until tag type changes and cleanup tag opens agent prompt", () => {
  const app = fs.readFileSync("public/app.js", "utf8");
  const css = fs.readFileSync("public/styles.css", "utf8");
  assert.match(app, /LS_DISMISSED_TAGS_KEY = "agent_sync_dismissed_tags_v1"/);
  assert.match(app, /function getSkillUsageTagKey\(/);
  assert.match(app, /function reconcileDismissedTags\(/);
  assert.match(app, /function dismissSkillTag\(/);
  assert.match(app, /function openSingleSkillCleanupPromptModal\(/);
  assert.match(app, /data-cleanup-prompt-skill=/);
  assert.match(app, /data-tag-dismiss-skill=/);
  assert.match(app, /<div class="lead">/);
  assert.match(app, /<button type="button" class="lead-name">/);
  assert.doesNotMatch(app, /<button type="button" class="lead">/);
  assert.match(css, /\.pill-close/);
  assert.match(css, /\.pill-action/);
  assert.match(css, /\.lead-name/);
});

test("installation, connecting and joining use separate prompts and the board route", () => {
  const prompts = buildPublicPrompts("https://sync.example.com");
  assert.match(prompts.install_single, /health_ok/);
  assert.match(prompts.install_single, /NO_PROXY/);
  assert.match(prompts.install_single, /绕过代理/);
  assert.match(prompts.install_single, /sync\.example\.com\/board/);
  assert.match(prompts.install_single, /127\.0\.0\.1:4392/);
  assert.doesNotMatch(prompts.install_single, /--(join|connect)-github/);
  assert.match(prompts.upgrade, /绕过代理/);
  assert.match(prompts.upgrade, /NO_PROXY/);
  assert.match(prompts.upgrade, /health_ok/);
  assert.match(prompts.upgrade, /127\.0\.0\.1:4392\/board/);
  assert.match(prompts.enable_cross_device, /--connect-github/);
  assert.equal(prompts.join_second_device, "");
  const join = buildPublicPrompts("https://sync.example.com", "alice/sync-data").join_second_device;
  for (const instruction of [prompts.install_single, prompts.enable_cross_device, join]) {
    assert.match(instruction, /--review-setup/);
    assert.match(instruction, /当前对话.*一份.*方案/);
    assert.match(instruction, /明确确认.*备份/);
    assert.match(instruction, /跳过/);
  }
  assert.match(prompts.install_single, /upgraded 为 false/);
  assert.match(prompts.install_single, /iCloud \/ 同步文件夹/);
  assert.match(prompts.enable_cross_device, /自动识别.*已有.*同步仓库/);
  assert.ok(join.indexOf("--review-setup") > join.indexOf("connected_peers"));
  assert.ok(prompts.enable_cross_device.indexOf("--review-setup") > prompts.enable_cross_device.indexOf("ledger.ok"));
  assert.match(join, /--join-github alice\/sync-data/);
  assert.match(join, /--repo-dir/);
  assert.match(join, /--switch-repo/);
  assert.match(prompts.enable_cross_device, /--join-github/);
  assert.match(prompts.enable_cross_device, /existing_sync_repos/);
  assert.match(prompts.enable_cross_device, /pending_delete/);
  assert.doesNotMatch(join, /--connect-github/);
  assert.match(join, /connected_peers/);
  assert.match(fs.readFileSync("public/app.js", "utf8"), /existing_sync_repos/);
  assert.match(fs.readFileSync("public/app.js", "utf8"), /setAttribute\("aria-label", label\)/);
});

test("board uses local-first fetch before background remote refresh and caches versioned static assets", () => {
  const app = fs.readFileSync("public/app.js", "utf8");
  assert.match(app, /async function refreshRemoteInBackground/);
  assert.match(app, /fetchRemote = "background"/);
  const { headers } = JSON.parse(fs.readFileSync("vercel.json", "utf8"));
  const assetRule = headers.find((h) => h.source.includes("styles") && h.source.includes("app"));
  assert.ok(assetRule);
  assert.match(
    assetRule.headers.find((h) => h.key === "Cache-Control")?.value || "",
    /immutable/,
  );
});

test("status cells isolate clicks from detail modal, show pending-delete guidance, and await forced rename sync", () => {
  const app = fs.readFileSync("public/app.js", "utf8");
  assert.doesNotMatch(app, /<tr data-detail-kind="skill"/);
  assert.match(app, /data-sync-hint/);
  assert.match(app, /if \(data\.syncHint\) return showToast\(data\.syncHint, "warn"\);/);
  assert.match(app, /gap\(title, "待删除"/);
  assert.match(app, /deleted-mark.*已删除/);
  assert.match(app, /if \(ui\.helperSyncPromise\)[\s\S]*await ui\.helperSyncPromise/);
});

test("multi-device matrix highlights local device columns and adapts layout across viewport widths", () => {
  const app = fs.readFileSync("public/app.js", "utf8");
  const css = fs.readFileSync("public/styles.css", "utf8");
  assert.match(app, /is-local-group/);
  assert.match(app, /is-local-col/);
  assert.match(app, /is-local-target/);
  assert.match(app, /<span class="local-pill">本机<\/span>/);
  assert.match(css, /\.group th\.is-local-group/);
  assert.match(css, /td\.status\.is-local-col/);
  assert.match(css, /@media \(max-width: 1240px\)/);
  assert.match(css, /min\(1480px/);
});

test("all connected devices expose edit icons in device menu and cloud merges device-names overrides", () => {
  const app = fs.readFileSync("public/app.js", "utf8");
  const css = fs.readFileSync("public/styles.css", "utf8");
  assert.match(app, /if \(devices && editable\)/);
  assert.match(app, /command\("rename-" \+ idx, svg\("Pencil", 17\), "edit-device", editLabel\)/);
  assert.match(app, /canHelperAct\("rename_peer_device"\)/);
  assert.match(app, /device_id: g\.id/);
  assert.match(app, /contents\/device-names\.json\?ref=sync-ledger/);
  assert.match(css, /\.device-row \.edit-device/);

  const state = buildMergedCloudState({
    repoName: "example/agent-sync-data",
    mainCommit: { sha: "abc1234", at: "2026-12-16T09:00:00+08:00" },
    mainSkills: new Map(),
    mainRulesMd: "",
    mainRulesAt: null,
    ledgerDevices: [
      {
        device: { id: "dev-a", display_name: "Personal Mac", platform: "macOS" },
        timestamps: { scanned_at: "2026-12-16T09:00:00+08:00" },
        clients: [{ id: "claude_code", name: "Claude Code", installed: true, rules_status: "synced" }],
        skills: [],
      },
      {
        device: { id: "dev-b", display_name: "Old Work Mac", platform: "macOS" },
        timestamps: { scanned_at: "2026-12-16T09:30:00+08:00" },
        clients: [{ id: "claude_code", name: "Claude Code", installed: true, rules_status: "synced" }],
        skills: [],
      },
      {
        device: {
          id: "dev-c",
          display_name: "Self Renamed Mac",
          display_name_updated_at: "2026-12-16T09:50:00.000+08:00",
          platform: "macOS",
        },
        timestamps: { scanned_at: "2026-12-16T09:50:00+08:00" },
        clients: [{ id: "claude_code", name: "Claude Code", installed: true, rules_status: "synced" }],
        skills: [],
      },
    ],
    deviceNames: {
      "dev-b": {
        display_name: "Work Mac Pro",
        updated_at: "2026-12-16T09:10:00.000+08:00",
        replaced_names: ["Old Work Mac"],
      },
      "dev-c": {
        display_name: "Stale Override",
        updated_at: "2026-12-16T09:40:00.000+08:00",
        replaced_names: ["Earlier Name"],
      },
    },
  });
  const byId = Object.fromEntries(state.devices.map((d) => [d.device.id, d.device.display_name]));
  assert.equal(byId["dev-a"], "Personal Mac");
  assert.equal(byId["dev-b"], "Work Mac Pro");
  assert.equal(byId["dev-c"], "Self Renamed Mac");
});

test("cloud health API publishes release versions with CORS and board checks updates + renders animated sync progress", () => {
  const helper = fs.readFileSync("public/install/agent_sync_helper.py", "utf8");
  const version = helper.match(/^HELPER_VERSION = "(\d+\.\d+\.\d+)"$/m)?.[1];
  assert.ok(version);

  const rHealth = mockRes();
  healthHandler({ method: "GET", headers: {} }, rHealth);
  assert.equal(rHealth.statusCode, 200);
  assert.equal(rHealth.headers["access-control-allow-origin"], "*");
  const h = rHealth.json();
  assert.equal(h.version, version);
  assert.equal(h.app_version, version);
  assert.equal(h.helper_release, version);

  const rOpt = mockRes();
  healthHandler({ method: "OPTIONS", headers: {} }, rOpt);
  assert.equal(rOpt.statusCode, 204);
  assert.equal(rOpt.headers["access-control-allow-origin"], "*");

  const app = fs.readFileSync("public/app.js", "utf8");
  const css = fs.readFileSync("public/styles.css", "utf8");
  assert.match(app, /async function checkLatestRelease/);
  assert.match(app, /getTargetHelperRelease/);
  assert.match(app, /网页看板已更新/);
  assert.match(app, /function startSyncTracker/);
  assert.match(app, /function renderSyncProgressDock/);
  assert.match(app, /info\?\.active_action/);
  assert.match(app, /sync-spinner/);
  assert.match(css, /button\.warn\.is-syncing/);
  assert.match(css, /\.sync-progress\s*\{/);
  assert.match(css, /@keyframes sync-shimmer/);
});

test("public launch readiness: open-source metadata, zero-prompt landing on /, WorkBuddy demo, locations, and Agent cleanup", async () => {
  const rootDir = path.resolve(process.cwd(), "..");
  const license = fs.readFileSync(path.join(rootDir, "LICENSE"), "utf8");
  assert.match(license, /MIT License/);

  const html = fs.readFileSync("public/index.html", "utf8");
  assert.match(html, /rel="canonical" href="https:\/\/agentsync\.vip\/"/);
  assert.match(html, /property="og:title"/);
  assert.match(html, /property="og:description"/);
  assert.match(html, /id="btn-github"[^>]*github\.com\/lukecao7\/agent-sync-board/);

  const app = fs.readFileSync("public/app.js", "utf8");
  assert.match(app, /\(publicRoot && params\.get\("remote"\) !== "1"\)/);
  assert.doesNotMatch(app, /hasKnownConnection/);
  assert.doesNotMatch(app, /history\.replaceState\(history\.state, "", "\/board"/);
  assert.match(app, /class="trust-strip"/);
  assert.match(app, /class="os-notice"/);
  assert.match(app, /function mountOverlay\(el\)/);
  assert.match(app, /function openSkillCleanupModal\(\)/);
  assert.match(app, /function buildSkillAuditPrompt\(\)/);
  assert.match(app, /function buildSkillCleanupPrompt\(/);
  assert.match(app, /class="detail-locations"/);
  assert.match(app, /btn-copy-skill-cleanup/);

  const css = fs.readFileSync("public/styles.css", "utf8");
  assert.match(css, /\.trust-strip\s*\{/);
  assert.match(css, /dialog > \.sync-toast/);

  const rState = mockRes();
  await stateHandler({ method: "GET", url: "/api/state?demo=1", headers: { host: "agentsync.vip" } }, rState);
  const demo = rState.json();
  assert.ok(demo.local_device.clients.some((c) => c.id === "workbuddy"), "demo primary clients should showcase WorkBuddy");
  assert.ok(demo.devices[1].clients.some((c) => c.id === "workbuddy"), "demo secondary clients should showcase WorkBuddy cross-device sync");

  const rDetail = mockRes();
  await detailHandler({ method: "GET", url: "/api/detail?kind=skill&id=plain-writing", headers: { host: "agentsync.vip" } }, rDetail);
  const det = rDetail.json().detail;
  assert.ok(Array.isArray(det.locations) && det.locations.length >= 3);
  assert.ok(det.locations.some((loc) => loc.path.startsWith("~/.workbuddy/skills/")));
});

test("sync folder mode (iCloud / Nutstore / OneDrive) exposes UI flow, CSS cards, and helper endpoints", () => {
  const helper = fs.readFileSync("public/install/agent_sync_helper.py", "utf8");
  assert.match(helper, /def bind_sync_folder\(/);
  assert.match(helper, /def detect_sync_folder_candidates\(/);
  assert.match(helper, /if path == "\/sync-folders":/);
  assert.match(helper, /if parsed\.path == "\/config\/sync-folder":/);
  assert.match(helper, /--connect-folder/);

  const app = fs.readFileSync("public/app.js", "utf8");
  assert.match(app, /function isFolderSync\(/);
  assert.match(app, /async function mountSyncFolderSetup\(/);
  assert.match(app, /\/config\/sync-folder/);
  assert.match(app, /iCloud \/ 同步文件夹（免翻墙）/);

  const css = fs.readFileSync("public/styles.css", "utf8");
  assert.match(css, /\.folder-card\s*\{/);
});

test("Windows Preview support exposes NTFS Junction fallback, Startup installer, shutdown endpoint, and OS switcher", () => {
  const helper = fs.readFileSync("public/install/agent_sync_helper.py", "utf8");
  assert.match(helper, /def link_or_copy_skill_dir\(/);
  assert.match(helper, /def remove_dir_or_link\(/);
  assert.match(helper, /mklink", "\/J"/);
  assert.match(helper, /if parsed\.path == "\/shutdown":/);

  const installPy = fs.readFileSync("public/install/install.py", "utf8");
  assert.match(installPy, /def _windows_startup_vbs_path\(/);
  assert.match(installPy, /def _start_windows_daemon\(/);
  assert.match(installPy, /platform_preview/);

  const uninstallPy = fs.readFileSync("public/install/uninstall.py", "utf8");
  assert.match(uninstallPy, /def _stop_windows_helper\(/);
  assert.match(uninstallPy, /AgentSyncHelper\.vbs/);

  const app = fs.readFileSync("public/app.js", "utf8");
  assert.match(app, /Windows 预览版/);
  assert.match(app, /irm \$\{origin\}\/install\/install\.py \| \$\{py\}/);
  assert.match(app, /data-os-pick="Windows"/);
  assert.match(app, /data-join-os="Windows"/);
  assert.match(app, /data-gh-join-os="Windows"/);
  assert.match(app, /function helperPyCmd\(/);
  assert.match(app, /enable_sync_folder/);
  assert.match(app, /join_sync_folder/);
  assert.doesNotMatch(app, /盘点这台 Mac/);
  assert.doesNotMatch(app, /把新指令词发给那台 Mac/);

  const macPrompts = buildPublicPrompts("https://agentsync.vip", "alice/sync-data", "macOS", { label: "iCloud 云盘", path: "~/Library/Mobile Documents/com~apple~CloudDocs/AgentSync" });
  assert.match(macPrompts.install_single, /iCloud \/ 同步文件夹/);
  assert.match(macPrompts.install_single, /Windows 预览版/);
  assert.match(macPrompts.enable_sync_folder, /--connect-folder/);
  assert.match(macPrompts.join_sync_folder, /iCloud 云盘/);

  const winPrompts = buildPublicPrompts("https://agentsync.vip", "alice/sync-data", "Windows", { label: "OneDrive", path: "~/OneDrive/AgentSync" });
  assert.match(winPrompts.install_single, /irm https:\/\/agentsync\.vip\/install\/install\.py \| python -/);
  assert.match(winPrompts.upgrade, /PowerShell/);
  assert.match(winPrompts.join_sync_folder, /python ~\/\.agent-sync\/bin\/agent_sync_helper\.py --connect-folder/);
  assert.match(winPrompts.join_second_device, /python ~\/\.agent-sync\/bin\/agent_sync_helper\.py --join-github alice\/sync-data/);
  assert.equal(winPrompts.uninstall_command, "python ~/.agent-sync/bin/uninstall_helper.py");
});

test("v2.8.1 exposes 15 AI tool adapters, hardened usage cleanup, and XSS-safe rendering", async () => {
  const helper = fs.readFileSync("public/install/agent_sync_helper.py", "utf8");
  for (const id of ["trae", "doubao_work", "opencode", "qoder", "lingma", "qwen_code", "copaw"]) {
    assert.ok(helper.includes(`"id": "${id}"`), `helper must include adapter ${id}`);
  }
  assert.match(helper, /def collect_skill_usage_stats\(/);
  assert.match(helper, /def resolve_primary_skill_dir\(/);
  assert.match(helper, /def resolve_active_skill_dirs\(/);
  assert.match(helper, /atomic_write\(cache_path,.*mode=0o600\)/);
  assert.match(helper, /s\.pop\("usage", None\)/);

  const uninstall = fs.readFileSync("public/install/uninstall.py", "utf8");
  assert.ok(uninstall.includes('"usage-cache.json"'), "uninstall.py must purge usage-cache.json on --purge-config");

  const app = fs.readFileSync("public/app.js", "utf8");
  for (const label of ["Trae", "豆包工作", "OpenCode", "Qoder", "通义灵码", "Qwen Code", "CoPaw"]) {
    assert.ok(app.includes(label), `app.js APP_DISPLAY must include ${label}`);
  }
  assert.match(app, /usage: "闲置优先"/);
  assert.match(app, /function usageBadgeHtml\(/);
  assert.match(app, /btn-clean-pick-rec/);
  assert.match(app, /本机使用率/);
  assert.match(app, /\$\{esc\(count\)\}/);
  assert.match(app, /\$\{esc\(submitLabel\)\}/);
  assert.match(app, /近 90 天/);
  assert.match(app, /关键词补搜/);
  assert.match(app, /custom_clients/);
  assert.match(app, /SKILL\.md/);
  assert.match(app, /board\.items\.filter\(\(it\) => Boolean\(it\.u\.local\)\)/);

  const html = fs.readFileSync("public/index.html", "utf8");
  for (const sym of ["brand-trae", "brand-doubao_work", "brand-qoder", "brand-lingma", "brand-qwen_code", "brand-copaw"]) {
    assert.ok(html.includes(`id="${sym}"`), `index.html must include SVG symbol ${sym}`);
  }
  assert.match(html, /og:description" content="[^"]*15 款 AI 工具/);

  const rState = mockRes();
  await stateHandler({ method: "GET", url: "/api/state?demo=1", headers: { host: "agentsync.vip" } }, rState);
  const demo = rState.json();
  assert.ok(demo.local_device.meta?.usage_summary?.recommended_cleanup_count >= 1, "demo must showcase recommended cleanup count");
  assert.ok(Array.isArray(demo.local_device.meta?.usage_summary?.scanned_clients), "demo usage_summary must list scanned_clients");
  const idleDemo = demo.cross_device_diff.unified_skills.find((s) => s.usage?.recommend_cleanup);
  assert.ok(idleDemo, "demo must include an idle skill marked recommend_cleanup");
  assert.ok(Array.isArray(idleDemo.locations) && idleDemo.locations.length >= 2, "demo idle skill must expose sanitized hidden folder paths");
});

test("latest version timestamps older than 3 calendar months are dimmed", () => {
  const app = fs.readFileSync("public/app.js", "utf8");
  const css = fs.readFileSync("public/styles.css", "utf8");
  assert.match(app, /fmtDateHtml\(latestAt,\s*\{\s*dimAfterMonths:\s*3\s*\}\)/);
  assert.match(css, /--time-stale:/);
  assert.match(css, /time\.is-stale,\s*time\.is-stale span/);

  const isoMsMatch = app.match(/function isoMs\(iso\)\s*\{[\s\S]*?\n  \}/);
  const olderMatch = app.match(/function isOlderThanMonths\(iso, months = 3, now = new Date\(\)\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(isoMsMatch && olderMatch, "date staleness helpers must exist in app.js");
  const isOlderThanMonths = new Function(
    "iso",
    "months",
    "now",
    `${isoMsMatch[0]}\n${olderMatch[0]}\nreturn isOlderThanMonths(iso, months, now);`,
  );
  const ref = new Date("2026-12-21T12:00:00+08:00");
  assert.equal(isOlderThanMonths("2026-12-21T11:55:00+08:00", 3, ref), false);
  assert.equal(isOlderThanMonths("2026-09-21T12:00:00+08:00", 3, ref), false);
  assert.equal(isOlderThanMonths("2026-09-21T11:59:59+08:00", 3, ref), true);
  assert.equal(isOlderThanMonths("2026-09-02T17:58:14+08:00", 3, ref), true);
  assert.equal(isOlderThanMonths("2026-02-28T12:00:00+08:00", 3, new Date("2026-05-31T12:00:00+08:00")), false);
  assert.equal(isOlderThanMonths("2026-02-27T23:59:59+08:00", 3, new Date("2026-05-31T12:00:00+08:00")), true);
  assert.equal(isOlderThanMonths(null, 3, ref), false);
});
