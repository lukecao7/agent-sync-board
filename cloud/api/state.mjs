import { isAuthEnabled, requireAuth, sendJson } from "./_lib/auth.mjs";
import { resolveRequestOrigin } from "./_lib/demo-data.mjs";
import { loadCloudBoard } from "./_lib/github-live.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  }
  const url = new URL(req.url || "/api/state", "http://localhost");
  const forceDemo = url.searchParams.get("demo") === "1";

  if (!forceDemo && !requireAuth(req, res)) return;

  try {
    const refresh = url.searchParams.get("refresh") === "1";
    const boardOrigin = resolveRequestOrigin(req);
    const { state } = await loadCloudBoard({ refresh, forceDemo, boardOrigin });
    return sendJson(res, 200, {
      ...state,
      auth_enabled: isAuthEnabled(),
    });
  } catch (err) {
    return sendJson(res, 500, {
      ok: false,
      error: `读取状态失败：${err.message || "unknown error"}`,
    });
  }
}
