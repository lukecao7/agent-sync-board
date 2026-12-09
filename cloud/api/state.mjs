import { isAuthEnabled, requireAuth, sendJson } from "./_lib/auth.mjs";
import { loadCloudBoard } from "./_lib/github-live.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { ok: false, error: "只读云端看板不接受写入请求" });
  }
  if (!requireAuth(req, res)) return;

  try {
    const url = new URL(req.url || "/api/state", "http://localhost");
    const refresh = url.searchParams.get("refresh") === "1";
    const { state } = await loadCloudBoard({ refresh });
    return sendJson(res, 200, {
      ...state,
      auth_enabled: isAuthEnabled(),
    });
  } catch (err) {
    return sendJson(res, 500, {
      ok: false,
      error: `读取云端状态失败：${err.message || "unknown error"}`,
    });
  }
}
