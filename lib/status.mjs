// Is an account actually usable? The vendor's own meters answer 200 for an
// account it has restricted: balances, usage, the task list and the check-in
// status all read fine while every chat comes back 403 code 11140 ("account
// has been restricted due to unusual activity"). A board that only reads meters
// therefore shows a dead account as healthy, which is exactly the confusion
// this file exists to remove.
//
// A probe is a real chat, so it is spent sparingly — the reference gateways
// that run the same accounts (workbuddy2api-panel, deepseek-harness) both
// avoid probing on a timer: one probes ban status through a meter read and
// never chats, the other only chats when a person clicks. The same accounts
// here must not see a chat per refresh, which is what would feed the very risk
// control that produces 11140.
//
// How long a hard verdict is trusted: an hour. A verdict a chat proved does not
// turn over in ten minutes, and re-proving a healthy account every half hour
// spends 48 real chats a day per account for no new information.
export const PROBE_TTL_MS = 60 * 60_000;
// A soft verdict (a throttle, a reset, a probe the channel refused) says little
// about the account, but it also is not evidence to spend another chat on: a
// quarter of an hour, not every ten-minute refresh.
export const SOFT_TTL_MS = 15 * 60_000;
// No account is probed more often than this, whatever its verdicts say. This is
// the floor the row's own "刷状态" button is held to as well: a click is not a
// licence to send a chat, and a burst of them must not become a chat burst.
export const MIN_PROBE_GAP_MS = 10 * 60_000;
export const HARD = new Set(["ok", "restricted", "expired", "exhausted"]);
export const probeTtl = health => (HARD.has(health) ? PROBE_TTL_MS : SOFT_TTL_MS);

// The probe asks for the smallest possible answer and reads only the first
// bytes: enough for the status line and the error envelope, not the reply.
export async function probeAccount(client) {
  const at = Date.now();
  // A sign-in that is due for renewal is renewed before the probe: without
  // this, the first board refresh after the access token's hour ends would
  // read 401 and cache "expired" for half an hour, while balance (which goes
  // through request()) renews fine — one row saying two opposite things.
  try { await client.refresh(); }
  catch (e) {
    if (client.account?.readOnly) return { health: "expired", code: 401, message: "登录已过期；这个账号来自只读来源，请重新登录", at };
    // a renewal failed for another reason: let the chat answer decide
  }
  const conv = randomHex(16);
  // The notice the row shows names what was actually tested, the way the
  // reference harness's probe does ("测试通过：<model> 正常返回").
  const model = client.realm === "ai" ? "default-model" : "deepseek-v4.1-flash";
  try {
    const response = await client.fetch(client.origin + "/v2/chat/completions", {
      method: "POST",
      headers: client.headers({
        Accept: "text/event-stream",
        "X-Conversation-ID": conv, "X-Conversation-Request-ID": conv,
        "X-Conversation-Message-ID": conv, "X-Request-ID": conv,
        "X-Agent-Type": "main", "X-Agent-Runtime": "local-agent"
      }),
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: "You are a helpful assistant." }, { role: "user", content: "hi" }],
        stream: true, max_tokens: 1
      })
    });
    if (response.ok) {
      // A 2xx alone proves nothing: a proxy or SSO can answer 200 with an HTML
      // login page, and the vendor can carry an error envelope in a 200 body.
      // Only a completion stream with no error envelope counts as usable.
      const type = String(response.headers.get("content-type") || "");
      if (/text\/html/i.test(type)) { try { await response.body?.cancel(); } catch {} return { health: "unknown", model, message: "探针被重定向到网页（代理或登录页）", at }; }
      const head = await readHead(response, 2048);
      const inband = head.match(/"code"\s*:\s*(11140|14018|11128)/);
      // A 2xx body that carries a business error is that error, whatever the
      // HTTP status says.
      if (inband) return { ...classify(Number(inband[1]) === 11140 ? 403 : Number(inband[1]) === 14018 ? 402 : 400, head), model, at };
      return { health: "ok", model, at };
    }
    // Only a refusal has a JSON envelope; a 2xx stream starts with an SSE
    // heartbeat comment, which is not JSON and must never be parsed as one.
    const text = await response.text().catch(() => "");
    const verdict = classify(response.status, text);
    // The gateway's 401 is an APISIX HTML page: "this sign-in is dead" and
    // "this request was blocked by risk control" look exactly the same, so the
    // status alone must not paint a live account as expired. A renewal is the
    // only authority (a restricted account's refresh still succeeds): ask it
    // when the token is due, and only a refusal there makes it expired.
    if (verdict.health === "expired" && client.account?.auth?.refresh && !client.account.readOnly) {
      try {
        await client.refresh(true);
        return { health: "forbidden", code: response.status, model, message: "会话仍然有效，但这个请求被上游拦截（可能是风控）；稍后重试，别反复触发", at };
      } catch (e) {
        // A renewal refused on its own grounds is the sign-in being dead; a
        // network or 5xx failure there proves nothing either way.
        if (/刷新令牌已到期|Invalid refresh|refresh token/i.test(String(e?.message || ""))) return { health: "expired", code: 401, model, message: "登录已失效，需要重新登录", at };
        return { health: "unknown", code: response.status, model, message: `请求被上游拒绝（HTTP ${response.status}），续期也无法确认原因`, at };
      }
    }
    return { ...verdict, model, at };
  } catch (e) {
    // A network failure says nothing about the account: keep the last verdict
    // rather than marking a working account as broken.
    if (e?.name === "AbortError" || e?.name === "TimeoutError") return { health: "unknown", model, message: "探针超时", at };
    return { health: "unreachable", model, message: String(e?.message || e).slice(0, 160), at };
  }
}

// The vendor's answers, as a status the board can paint.
export function classify(status, text) {
  const body = String(text || "");
  // An SSE frame wraps its JSON in `data:`; read the first one that parses so a
  // code carried in a stream is seen the same as one in a plain envelope.
  const parsed = safeJSON(body) || safeJSON(String(body.match(/^\s*data:\s*(\{.*\})\s*$/m)?.[1] || ""));
  // The code can sit in five places depending on the route (as explained() in
  // the provider knows): inner error, data, the envelope, a string error.
  const at = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
  const code = Number(
    at?.internal_code ?? at?.code ?? at?.data?.code ?? parsed?.code ?? parsed?.data?.code
    ?? (typeof parsed?.error === "string" ? parsed.error.match(/^(\d{5}):/)?.[1] : undefined)
  ) || 0;
  const zh = body.match(/"(?:displayMsg|displayTips)"\s*:\s*\{[^}]*"zh"\s*:\s*"([^"]+)"/)?.[1]
    || body.match(/"msg"\s*:\s*"([^"]+)"/)?.[1] || "";
  // A restriction is recognized by its code or its words, whatever the status:
  // the Messages route can wrap 11140 in something other than a 403.
  if (code === 11140 || /restricted due to unusual activity|账号存在异常行为|帳號存在異常行為/i.test(body)) {
    return { health: "restricted", code: 11140, message: "账号存在异常行为，已被限制使用" };
  }
  if (status === 401) return { health: "expired", code: 401, message: "登录已失效，需要重新登录" };
  if (status === 429) return { health: "limited", code: 429, message: "上游限流，稍后自动重试" };
  if (status === 402 || code === 14018) return { health: "exhausted", code: code || 402, message: "积分不足或额度用尽" };
  // 11128 is "request illegal": the request's shape was refused (a harness
  // opening, a first message that isn't the system prompt). It says nothing
  // about the account and must never paint a working account as broken.
  if (code === 11128) return { health: "unknown", code, message: "探针请求被渠道校验拦截（与账号无关）" };
  if (status === 403) return { health: "forbidden", code, message: zh || "这个账号没有权限" };
  if (status >= 500) return { health: "upstream", code, message: zh || `上游 HTTP ${status}` };
  if (status === 403 && !body.trim()) return { health: "unknown", code, message: "403 没有说明原因" };
  return { health: "failed", code, message: zh || `HTTP ${status}` };
}

function safeJSON(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// A bounded read: enough for an envelope, never the whole reply. A completion
// stream may stay open after its first events, so the read is bounded in time
// as well as bytes — the probe must never hang a board refresh.
async function readHead(response, limit, ms = 4000) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve("timeout"), ms); });
  try {
    while (text.length < limit) {
      const next = await Promise.race([reader.read(), timeout]);
      if (next === "timeout" || next.done) break;
      text += decoder.decode(next.value, { stream: true });
      // The stream is a completion: the first chunk already tells a stream from
      // an envelope, and waiting for more would only cost time.
      if (/"code"\s*:|\[DONE\]|data:\s*\{/.test(text)) break;
    }
  } finally {
    clearTimeout(timer);
    try { await reader.cancel(); } catch {}
  }
  return text.slice(0, limit);
}

function randomHex(n) {
  const bytes = new Uint8Array(n);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

// What the board and the page say about a health value.
export const HEALTH_TEXT = {
  ok: { label: "可用", tone: "ok" },
  restricted: { label: "已被限制", tone: "urgent" },
  expired: { label: "登录失效", tone: "urgent" },
  exhausted: { label: "额度用尽", tone: "warn" },
  limited: { label: "被限流", tone: "warn" },
  forbidden: { label: "无权限", tone: "warn" },
  upstream: { label: "上游故障", tone: "warn" },
  unreachable: { label: "连不上", tone: "warn" },
  failed: { label: "不可用", tone: "warn" },
  unknown: { label: "未检测", tone: "" }
};

export function healthOf(row) {
  return row?.status?.health || "unknown";
}

// One line for a person who just pressed a button, shaped like the reference
// harness's probe notice: the verdict first, the reason after it. "刷状态"
// answers with this instead of a bare "已生效", because the interesting part is
// whether the account can actually be used — not whether the click landed.
export function probeNotice(row) {
  const s = row?.status;
  if (!s) return { tone: "", text: "已读取：还没有可用性结论" };
  const model = s.model ? `：${s.model}` : "";
  if (s.health === "ok") return { tone: "ok", text: `测试通过${model} 正常返回` };
  const reason = s.message || HEALTH_TEXT[s.health]?.label || s.health;
  return { tone: "warn", text: `测试未通过${model} — ${reason}` };
}

export function isUsable(row) {
  const h = healthOf(row);
  return h === "ok" || h === "unknown";
}
