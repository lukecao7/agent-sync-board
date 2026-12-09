import {
  clearSessionCookie,
  isAuthenticated,
  isAuthEnabled,
  issueSessionCookie,
  sendJson,
  verifyPasscode,
} from "./_lib/auth.mjs";

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    if (chunks.reduce((n, b) => n + b.length, 0) > 8192) break;
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return sendJson(res, 200, {
      ok: true,
      auth_required: isAuthEnabled(),
      authenticated: isAuthenticated(req),
    });
  }

  if (req.method === "POST") {
    const body = await readJsonBody(req);
    const passcode = typeof body.passcode === "string" ? body.passcode : "";
    if (!verifyPasscode(passcode)) {
      await new Promise((r) => setTimeout(r, 350));
      return sendJson(res, 401, {
        ok: false,
        authenticated: false,
        error: "口令不正确，请重新输入",
      });
    }
    issueSessionCookie(req, res);
    return sendJson(res, 200, {
      ok: true,
      authenticated: true,
    });
  }

  if (req.method === "DELETE") {
    clearSessionCookie(req, res);
    return sendJson(res, 200, {
      ok: true,
      authenticated: false,
    });
  }

  return sendJson(res, 405, { ok: false, error: "Method not allowed" });
}
