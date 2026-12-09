import { requireAuth, sendJson } from "./_lib/auth.mjs";
import { loadCloudBoard } from "./_lib/github-live.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  }
  if (!requireAuth(req, res)) return;

  try {
    const url = new URL(req.url || "/api/detail", "http://localhost");
    const kind = url.searchParams.get("kind") || "";
    const id = url.searchParams.get("id") || "";
    if (!kind || !id) {
      return sendJson(res, 400, { ok: false, error: "Missing kind or id" });
    }
    const { details } = await loadCloudBoard();
    const detail = details?.[`${kind}:${id}`] || null;
    if (!detail) {
      return sendJson(res, 404, { ok: false, error: "Not found" });
    }
    return sendJson(res, 200, { ok: true, detail });
  } catch (err) {
    return sendJson(res, 500, {
      ok: false,
      error: `读取详情失败：${err.message || "unknown error"}`,
    });
  }
}
