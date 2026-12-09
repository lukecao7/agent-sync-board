import { isAuthEnabled, sendJson } from "./_lib/auth.mjs";

export default function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  }
  return sendJson(res, 200, {
    ok: true,
    service: "agent-sync-board-cloud",
    mode: "cloud-read-only",
    auth_required: isAuthEnabled(),
    live_github_enabled: Boolean((process.env.GITHUB_READ_TOKEN || "").trim()),
  });
}
