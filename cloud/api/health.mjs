import { isAuthEnabled, sendJson } from "./_lib/auth.mjs";

export default function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  }
  return sendJson(res, 200, {
    ok: true,
    service: "agent-sync-board",
    version: "2.0.0",
    mode: isAuthEnabled() ? "private-passcode" : "public-v1",
    auth_required: isAuthEnabled(),
    feedback_enabled: Boolean(
      (process.env.FEISHU_WEBHOOK_URL || "").trim() ||
        ((process.env.FEEDBACK_GITHUB_REPO || "").trim() && (process.env.FEEDBACK_GITHUB_TOKEN || "").trim())
    ),
  });
}
