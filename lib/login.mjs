// Protocol-level sign-in for accounts whose stored tokens were revoked. This is
// the same handshake the WorkBuddy web login performs, over HTTP only:
//
//   GET  /auth-v2/realms/copilot/signin/phone/login   -> session_state
//   POST /auth-v2/realms/copilot/signin/phone/sms     -> sends the SMS code
//   POST /auth-v2/realms/copilot/signin/phone/verify  -> ticket (ready_to_login)
//   GET  /auth-v2/realms/copilot/signin/finalize      -> access/refresh token
//
// The only input the protocol cannot produce itself is the SMS code: it is
// delivered to the account's phone. `start` persists the session (0600) so
// `complete` can finish it once the code is at hand; nothing else is manual.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { dataDir } from "./store.mjs";

const WB = process.env.WORKBUDDY_PRO_LOGIN_BASE || "https://www.workbuddy.cn";
const BASE = `${WB}/auth-v2/realms/copilot/signin`;
const REDIRECT = `${WB}/login/signin-callback?platform=workbuddy`;
const HEADERS = { Accept: "application/json", Origin: WB, Referer: `${WB}/login` };
const PENDING = () => join(dataDir, "login-pending.json");

async function jsonFetch(url, init = {}) {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

// `+86 <11 digits>` is what the page sends; a bare number is accepted too.
export const e164 = phone => (/^\+/.test(String(phone)) ? String(phone) : `+86 ${String(phone).replace(/\D/g, "")}`);

export async function startPhoneLogin({ phone, platform = "workbuddy", send = true } = {}) {
  const state = randomUUID();
  const started = await jsonFetch(`${BASE}/phone/login?platform=web&redirect_uri=${encodeURIComponent(REDIRECT)}&state=${state}`, { headers: HEADERS });
  if (started.status !== 200 || !started.body?.session_state) {
    throw new Error(`登录会话创建失败：HTTP ${started.status} ${JSON.stringify(started.body).slice(0, 120)}`);
  }
  const sessionState = started.body.session_state;
  const pending = { phone: e164(phone), rawPhone: String(phone), state, sessionState, at: Date.now(), sentAt: 0 };
  writeFileSync(PENDING(), JSON.stringify(pending, null, 2), { mode: 0o600 });
  try { chmodSync(PENDING(), 0o600); } catch {}
  if (!phone || !send) return { state, sessionState, sent: false };
  const result = await sendPendingCode(pending);
  return { state, sessionState, ...result };
}

// Send (or re-send after a cooldown) the code for a saved session. A send that
// lands updates sentAt in the pending file; the session itself stays usable.
export async function sendPendingCode(pending = readPending()) {
  if (!pending?.sessionState) throw new Error("没有待完成的登录会话：先运行 start");
  const sent = await jsonFetch(`${BASE}/phone/sms`, {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ session_state: pending.sessionState, phone: pending.phone })
  });
  const status = sent.body?.status || "";
  if (status === "cooldown") throw Object.assign(new Error("发码冷却中：等 60~120 秒再运行 send"), { cooldown: true });
  if (status === "captcha_required") throw new Error("发码要求滑块验证（captcha_required），需要用浏览器完成");
  if (sent.status !== 200 || !["ok", "success"].includes(status)) {
    throw new Error(`发码失败：HTTP ${sent.status} ${JSON.stringify(sent.body || {}).slice(0, 120)}`);
  }
  pending.sentAt = Date.now();
  writeFileSync(PENDING(), JSON.stringify(pending, null, 2), { mode: 0o600 });
  return { sent: true };
}

export function readPending() {
  try { return JSON.parse(readFileSync(PENDING(), "utf8")); } catch { return null; }
}

export function clearPending() {
  try { writeFileSync(PENDING(), "", { mode: 0o600 }); } catch {}
}

// Verify the SMS code, then finalize the token. Returns the WB token set plus
// the account the server says it belongs to (uid), for the caller to check
// against the account being rescued.
export async function completePhoneLogin({ code, pending = readPending(), platform = "workbuddy" } = {}) {
  if (!pending?.sessionState) throw new Error("没有待完成的登录会话：先运行 start");
  const verify = await jsonFetch(`${BASE}/phone/verify`, {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ session_state: pending.sessionState, phone: pending.phone, sms_code: String(code) })
  });
  const v = verify.body || {};
  const status = v.status || "";
  if (status === "account_select_required") {
    throw new Error(`手机号下有多个账号，需要选择：${JSON.stringify(v.accounts || []).slice(0, 200)}`);
  }
  if (status !== "ready_to_login" || !v.ticket) {
    if (status === "oneid_required") throw new Error("该号码需要走 OneID 交换，当前流程未覆盖");
    throw new Error(`验证码校验失败：HTTP ${verify.status} ${(v.error || v.message || status || "").slice(0, 120)}`);
  }
  const finalized = await jsonFetch(`${BASE}/finalize?ticket=${encodeURIComponent(v.ticket)}&response_type=token&session_state=${encodeURIComponent(pending.sessionState)}`, { headers: HEADERS });
  const f = finalized.body || {};
  const data = f.data || f;
  const access = data.access_token || data.accessToken || f.access_token || "";
  const refresh = data.refresh_token || data.refreshToken || f.refresh_token || "";
  if (!access) throw new Error(`finalize 未返回 access_token：${JSON.stringify(f).slice(0, 160)}`);
  const tokens = {
    access,
    refresh,
    expires: Number(data.expires_at || data.expiresAt) || (Number(data.expires_in || data.expiresIn) ? Date.now() + Number(data.expires_in || data.expiresIn) * 1000 : 0),
    refreshExpiresAt: Number(data.refresh_expires_at || data.refreshExpiresAt) || 0,
    tokenType: data.token_type || data.tokenType || "Bearer",
    domain: data.domain || ""
  };
  // Which account did the handshake sign in? The WB endpoint needs the state
  // the login was started with.
  let uid = "";
  const acc = await jsonFetch(`${WB}/v2/plugin/login/account?state=${encodeURIComponent(pending.state)}`, {
    headers: { ...HEADERS, Authorization: `Bearer ${access}`, "X-No-User-Id": "true", "X-No-Enterprise-Id": "true" }
  });
  uid = String(acc.body?.data?.uid || acc.body?.uid || "");
  clearPending();
  return { uid, tokens, account: acc.body?.data || acc.body || {} };
}