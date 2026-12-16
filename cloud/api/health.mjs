import { isAuthEnabled, sendJson } from "./_lib/auth.mjs";
import { APP_VERSION, HELPER_RELEASE } from "./_lib/demo-data.mjs";

export default function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  }
  return sendJson(res, 200, {
    ok: true,
    service: "agent-sync-board",
    version: APP_VERSION,
    app_version: APP_VERSION,
    helper_release: HELPER_RELEASE,
    mode: isAuthEnabled() ? "private-passcode" : "public-v1",
    auth_required: isAuthEnabled(),
    feedback_enabled: Boolean(
      (process.env.FEISHU_WEBHOOK_URL || "").trim() ||
        ((process.env.FEEDBACK_GITHUB_REPO || "").trim() && (process.env.FEEDBACK_GITHUB_TOKEN || "").trim())
    ),
  });
}
