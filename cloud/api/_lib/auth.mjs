import crypto from "node:crypto";

const COOKIE_NAME = "agent_sync_session";
const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days

function getPasscode() {
  return (process.env.BOARD_PASSCODE || "").trim();
}

function getSigningSecret() {
  const explicit = (process.env.SESSION_SECRET || "").trim();
  if (explicit) return explicit;
  const pass = getPasscode();
  return crypto.createHash("sha256").update(`agent-sync-session-key:${pass}`).digest("hex");
}

export function isAuthEnabled() {
  return getPasscode().length > 0;
}

export function verifyPasscode(candidate) {
  const expected = getPasscode();
  if (!expected) return true;
  if (typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const a = crypto.createHash("sha256").update(expected, "utf8").digest();
  const b = crypto.createHash("sha256").update(trimmed, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

export function signSessionToken(nowSec = Math.floor(Date.now() / 1000)) {
  const exp = nowSec + SESSION_TTL_SEC;
  const payload = `v1.${exp}`;
  const sig = crypto.createHmac("sha256", getSigningSecret()).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

export function verifySessionToken(token, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp <= nowSec) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const expectedSig = crypto.createHmac("sha256", getSigningSecret()).update(payload).digest("hex");
  if (parts[2].length !== expectedSig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(parts[2], "utf8"), Buffer.from(expectedSig, "utf8"));
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

export function isAuthenticated(req) {
  if (!isAuthEnabled()) return true;
  const cookies = parseCookies(req.headers?.cookie || "");
  return verifySessionToken(cookies[COOKIE_NAME]);
}

function isSecureRequest(req) {
  if (process.env.VERCEL === "1") return true;
  const proto = req?.headers?.["x-forwarded-proto"];
  return proto === "https";
}

export function issueSessionCookie(req, res) {
  const token = signSessionToken();
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isSecureRequest(req)) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
}

export function clearSessionCookie(req, res) {
  const attrs = [
    `${COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (isSecureRequest(req)) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.end(body);
}

export function requireAuth(req, res) {
  if (isAuthenticated(req)) return true;
  sendJson(res, 401, {
    ok: false,
    auth_required: true,
    error: "需要输入访问口令",
  });
  return false;
}
