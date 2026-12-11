import crypto from "node:crypto";
import { sendJson } from "./_lib/auth.mjs";

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_PER_IP = 5;
const ipHits = new Map();

const CATEGORY_META = {
  bug: { label: "问题报错", ghLabel: "bug" },
  feature: { label: "功能建议", ghLabel: "enhancement" },
  adapter: { label: "新工具适配", ghLabel: "adapter-request" },
};

const ALLOWED_DIAG_KEYS = [
  "os",
  "browser",
  "view_mode",
  "helper_connected",
  "helper_version",
  "client_count",
  "active_tab",
  "app_version",
];

const BUILTIN_ALLOWED_ORIGINS = new Set([
  "https://agentsync.vip",
  "https://www.agentsync.vip",
  "https://agent-sync-board.vercel.app",
]);

function isFeedbackCorsAllowed(origin, req) {
  if (!origin) return true;
  const clean = String(origin).trim().replace(/\/$/, "");
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(clean)) return true;
  if (BUILTIN_ALLOWED_ORIGINS.has(clean)) return true;
  const host = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "").trim();
  if (host && (clean === `https://${host}` || clean === `http://${host}`)) return true;
  const extra = (process.env.FEEDBACK_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
  return extra.includes(clean);
}

function setCors(req, res) {
  const origin = req?.headers?.origin;
  if (origin && isFeedbackCorsAllowed(origin, req)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > 16384) break;
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function getClientIp(req) {
  const xff = String(req?.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  return xff || req?.socket?.remoteAddress || "unknown";
}

function checkRateLimit(ip, now = Date.now()) {
  const list = (ipHits.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX_PER_IP) {
    ipHits.set(ip, list);
    return false;
  }
  list.push(now);
  ipHits.set(ip, list);
  return true;
}

export function sanitizeDiagnostics(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const key of ALLOWED_DIAG_KEYS) {
    const val = raw[key];
    if (typeof val === "boolean" || typeof val === "number") {
      out[key] = val;
    } else if (typeof val === "string") {
      out[key] = val.trim().slice(0, 64);
    }
  }
  return out;
}

export function buildFeishuPayload({ category, message, contact, diagnostics, secret = "", timestampSec = Math.floor(Date.now() / 1000) }) {
  const meta = CATEGORY_META[category] || CATEGORY_META.bug;
  const diagLines = Object.entries(diagnostics)
    .map(([k, v]) => `- **${k}**: \`${v}\``)
    .join("\n");
  const contactLine = contact ? `\n**联系方式（仅作者可见）**：${contact}` : "\n**联系方式**：未填写";
  const payload = {
    msg_type: "interactive",
    card: {
      header: {
        title: { tag: "plain_text", content: `[Agent Sync 反馈] ${meta.label}` },
        template: category === "bug" ? "red" : category === "adapter" ? "orange" : "blue",
      },
      elements: [
        {
          tag: "div",
          text: { tag: "lark_md", content: `**用户反馈内容**\n${message}${contactLine}` },
        },
        { tag: "hr" },
        {
          tag: "div",
          text: { tag: "lark_md", content: `**匿名环境信息**\n${diagLines || "- 无"}` },
        },
      ],
    },
  };
  if (secret) {
    const ts = String(timestampSec);
    const stringToSign = `${ts}\n${secret}`;
    payload.timestamp = ts;
    payload.sign = crypto.createHmac("sha256", stringToSign).update("").digest("base64");
  }
  return payload;
}

export function buildGitHubIssuePayload({ category, message, hasContact, contact, diagnostics, isPrivateRepo = false }) {
  const meta = CATEGORY_META[category] || CATEGORY_META.bug;
  const firstLine = message.split("\n")[0].trim().slice(0, 56);
  const title = `[${meta.label}] ${firstLine}`;
  const diagBlock = JSON.stringify(diagnostics, null, 2);
  const contactNote = hasContact
    ? isPrivateRepo
      ? `**联系方式**：${contact}`
      : "**联系方式**：用户已填写（为保护用户隐私，未公开写入公开 Issue，请通过飞书私密通知查看）"
    : "**联系方式**：未填写";

  const body = [
    `### 用户反馈（${meta.label}）`,
    "",
    message,
    "",
    contactNote,
    "",
    "### 自动附带匿名环境信息",
    "```json",
    diagBlock,
    "```",
  ].join("\n");

  return {
    title,
    body,
    labels: ["user-feedback", meta.ghLabel],
  };
}

export async function deliverFeedback(
  { category, message, contact, diagnostics },
  { fetchImpl = globalThis.fetch, env = process.env } = {}
) {
  const delivered = [];
  const errors = [];

  const feishuUrl = (env.FEISHU_WEBHOOK_URL || "").trim();
  const feishuSecret = (env.FEISHU_WEBHOOK_SECRET || "").trim();
  if (feishuUrl) {
    try {
      const payload = buildFeishuPayload({ category, message, contact, diagnostics, secret: feishuSecret });
      const res = await fetchImpl(feishuUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || (typeof out.code === "number" && out.code !== 0) || (typeof out.StatusCode === "number" && out.StatusCode !== 0)) {
        throw new Error(`Feishu HTTP ${res.status} ${out.msg || out.StatusMessage || ""}`.trim());
      }
      delivered.push("feishu");
    } catch (err) {
      errors.push(`feishu: ${err.message}`);
    }
  }

  const ghRepo = (env.FEEDBACK_GITHUB_REPO || "").trim();
  const ghToken = (env.FEEDBACK_GITHUB_TOKEN || "").trim();
  const isPrivateRepo = (env.FEEDBACK_GITHUB_PRIVATE || "").trim() === "1";
  if (ghRepo && ghToken) {
    try {
      const issue = buildGitHubIssuePayload({
        category,
        message,
        hasContact: Boolean(contact),
        contact,
        diagnostics,
        isPrivateRepo,
      });
      const res = await fetchImpl(`https://api.github.com/repos/${ghRepo}/issues`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "agent-sync-feedback",
        },
        body: JSON.stringify(issue),
      });
      if (!res.ok) {
        throw new Error(`GitHub Issues HTTP ${res.status}`);
      }
      delivered.push("github_issue");
    } catch (err) {
      errors.push(`github_issue: ${err.message}`);
    }
  }

  return { delivered, errors, configured: Boolean(feishuUrl || (ghRepo && ghToken)) };
}

export function resetRateLimiterForTests() {
  ipHits.clear();
}

export default async function handler(req, res) {
  setCors(req, res);

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  }

  const origin = req?.headers?.origin;
  if (origin && !isFeedbackCorsAllowed(origin, req)) {
    return sendJson(res, 403, { ok: false, error: "来源域名不在允许范围内" });
  }

  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return sendJson(res, 429, { ok: false, error: "提交过于频繁，请几分钟后再试" });
  }

  const body = await readJsonBody(req);
  // Silent drop for spam bots filling the honeypot field
  if (typeof body.website === "string" && body.website.trim().length > 0) {
    return sendJson(res, 200, { ok: true, message: "已收到反馈，感谢！" });
  }

  const category = CATEGORY_META[body.category] ? body.category : "bug";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const contact = typeof body.contact === "string" ? body.contact.trim().slice(0, 120) : "";
  const diagnostics = sanitizeDiagnostics(body.diagnostics);

  if (message.length < 3 || message.length > 1500) {
    return sendJson(res, 400, { ok: false, error: "反馈内容需在 3 到 1500 字之间" });
  }

  const result = await deliverFeedback({ category, message, contact, diagnostics });
  if (!result.configured) {
    return sendJson(res, 503, {
      ok: false,
      error: "反馈通道尚未配置（请站长在 Vercel 环境变量中配置 FEISHU_WEBHOOK_URL 或 FEEDBACK_GITHUB_REPO + FEEDBACK_GITHUB_TOKEN）",
    });
  }
  if (!result.delivered.length) {
    return sendJson(res, 502, {
      ok: false,
      error: "反馈暂时发送失败，请稍后重试",
    });
  }

  return sendJson(res, 200, {
    ok: true,
    channels: result.delivered,
    message: "已收到你的反馈，谢谢！",
  });
}
