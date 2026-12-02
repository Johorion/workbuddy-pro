// One HTTP client for both builds. Requests carry what WorkBuddy's own client
// sends (the desktop app's User-Agent and client headers), because a request
// without them is refused (10085) or counted under no client at all. The
// renewal is the same call the provider makes, and the result is written back
// only for an account this plugin is allowed to write (Magpie's own store).
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { listAccounts, saveAuth } from "./accounts.mjs";
import { dataDir, withLock } from "./store.mjs";

// How long a refresh's result answers for the refresh token it spent: a caller
// that read the old token before it was rotated takes this instead of spending
// it a second time.
const KEEP_RENEWED_MS = 60_000;
const RENEWED = new Map();
// One renewal per refresh token, across every client in this process: the board
// and a job can ask for the same account at the same moment.
const INFLIGHT = new Map();

export const REALM_ORIGIN = { cn: "https://www.workbuddy.cn", ai: "https://www.workbuddy.ai" };
export const APP = {
  cn: { app: "5.9.3", cli: "2.165.0", appName: "WorkBuddy", ua: "WorkBuddy/5.9.3 WorkBuddy/5.9.3 CLI/2.165.0" },
  ai: { app: "5.9.3", cli: "2.165.0", appName: "workbuddy-ai", ua: "WorkBuddy/5.9.3 workbuddy-ai/5.9.3 CLI/2.165.0" }
};

export class UpstreamError extends Error {
  constructor(path, status, payload) {
    super(`${path}: HTTP ${status}，${payload?.msg || payload?.message || `code=${payload?.code}`}`);
    this.code = payload?.code;
    this.status = status;
  }
}

// Too many requests: the upstream turned the call away without acting on it,
// so it is safe to send again later. Jobs that only hit this are deferred,
// not failed.
export class RateLimited extends UpstreamError {
  constructor(path, payload) {
    super(path, 429, payload);
    this.message = `${path}: 上游限流（HTTP 429），稍后会自动重试`;
    this.limited = true;
  }
}

// Retry-After is seconds or an HTTP date; without one, back off 5 s then 20 s.
export function backoff(response, attempt) {
  const header = response?.headers?.get("retry-after");
  const seconds = header == null ? NaN : /^\d+$/.test(header.trim()) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Math.min(60_000, Math.max(1000, Number.isFinite(seconds) ? seconds * 1000 : [5000, 20_000][attempt] ?? 20_000));
}

export class WorkBuddyClient {
  constructor(account, config, { fetcher = fetch, gap = 1000, signal, wait = delay, app = APP, save = true } = {}) {
    this.account = account;
    this.wait = wait;
    this.config = config;
    this.fetcher = fetcher;
    // A rescue writes a token to every store it must reach itself (magpie,
    // this plugin's own store, another tool's file); it turns this off so the
    // client does not also write one of them.
    this.save = save;
    this.gap = gap;
    this.signal = signal;
    this.app = app;
    if (!REALM_ORIGIN[account.realm]) throw new Error(`账号 ${account.id} 缺少版本（realm），无法决定请求发往哪个站点`);
    this.realm = account.realm;
    this.origin = REALM_ORIGIN[this.realm];
    this.lastRequest = 0;
  }

  headers(extra = {}) {
    const a = this.account.auth, app = this.app[this.realm];
    const headers = {
      Authorization: `Bearer ${a.access}`, "X-User-Id": a.uid,
      "Content-Type": "application/json", Accept: "application/json, text/plain, */*",
      Origin: this.origin, Referer: `${this.origin}/profile/growth-center`,
      "X-Domain": a.domain || new URL(this.origin).host, "X-Product": "SaaS",
      "X-IDE-Type": "WorkBuddy", "X-IDE-Name": "WorkBuddy", "X-IDE-Version": app.app,
      "X-Requested-With": "XMLHttpRequest", "X-Agent-Intent": "craft", "X-Agent-Purpose": "conversation",
      "User-Agent": app.ua,
      ...(a.enterpriseId ? { "X-Enterprise-Id": a.enterpriseId, "X-Tenant-Id": a.enterpriseId } : { "X-No-Enterprise-Id": "1" })
    };
    return Object.assign(headers, extra);
  }

  async fetch(url, init = {}) {
    if (this.config.proxy && !globalThis.Bun && this.fetcher === globalThis.fetch) throw new Error("HTTP 代理需要使用 Bun 启动");
    const wait = this.gap - (Date.now() - this.lastRequest);
    if (wait > 0) await delay(wait, undefined, { signal: this.signal });
    this.lastRequest = Date.now();
    const signal = this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    return this.fetcher(url, { ...init, signal, ...(this.config.proxy ? { proxy: this.config.proxy } : {}) });
  }

  // WorkBuddy can refuse a token long before its stated end (a revoked or
  // re-signed-in session). One 401 on a renewable sign-in is answered by a
  // forced renewal and one more send; anything after that is the caller's.
  async request(path, options = {}) {
    try {
      return await this.attempt(path, options);
    } catch (e) {
      const renewable = this.account.renewable !== false && !this.account.readOnly && !!this.account.auth.refresh;
      if (!(e?.unauthorized || e?.status === 401) || !renewable || options.retried) throw e;
      await this.refresh(true);
      return this.attempt(path, { ...options, retried: true });
    }
  }

  async attempt(path, { body, billing = false, renew = true, envelope = false, headers = {}, retried = false, base = billing ? (this.realm === "cn" ? "https://www.codebuddy.cn" : this.origin) : this.origin } = {}) {
    if (renew) await this.refresh();
    let response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await this.fetch(base + path, {
          method: body === undefined ? "GET" : "POST", headers: this.headers(headers),
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
      } catch (e) {
        // A dropped connection or a timeout is the network, not the account: a
        // scheduled window is worth one more try before the round fails.
        const transient = ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT"].includes(e?.cause?.code || e?.code);
        if (!transient || attempt >= 1 || this.signal?.aborted) throw e;
        await this.wait(backoff(null, attempt), undefined, { signal: this.signal });
        continue;
      }
      // 429 is the vendor's own throttle; 502/503/504 are its edge. Both are
      // safe to send again: nothing acted on the request.
      const retriable = response.status === 429 || [502, 503, 504].includes(response.status);
      if (!retriable) break;
      if (attempt >= 2) {
        if (response.status === 429) { let payload = {}; try { payload = JSON.parse(await response.text()); } catch {} throw new RateLimited(path, payload); }
        break;
      }
      await this.wait(backoff(response, attempt), undefined, { signal: this.signal });
    }
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); }
    catch {
      // A refused sign-in from WorkBuddy's front door is an HTML page, not its
      // usual {code,msg} envelope; saying "not JSON" would hide the real cause.
      if (response.status === 401) throw Object.assign(new UpstreamError(path, 401, { msg: "登录已失效，需要重新登录" }), { unauthorized: true, retried });
      throw new Error(`${path}: HTTP ${response.status}，上游返回 ${response.headers.get("content-type") || "未知类型"}，不是 JSON`);
    }
    if (!response.ok || (payload.code !== undefined && payload.code !== 0)) {
      const error = new UpstreamError(path, response.status, payload);
      if (response.status === 401) { error.unauthorized = true; error.retried = retried; }
      throw error;
    }
    return envelope ? payload : payload.data;
  }

  // A renewal is one call at a time per refresh token: Magpie's gateway, its CLI
  // and this service can all rotate the same token, and the loser is signed out.
  // The lock and the result cache are keyed on the refresh token itself, so two
  // accounts made from the same sign-in share one call, and a client that read
  // the old token before it was spent takes the result instead of spending it.
  async refresh(force = false) {
    const account = this.account;
    if (!account.auth.refresh) return false;
    if (!force && (!account.auth.expires || account.auth.expires > Date.now() + 2 * 3600_000)) return false;
    if (account.auth.refreshExpiresAt && Date.now() >= account.auth.refreshExpiresAt && account.auth.expires && account.auth.expires <= Date.now() + 2 * 3600_000) {
      throw new Error("登录已过期（刷新令牌已到期），请重新登录");
    }
    if (account.readOnly) {
      if (account.auth.expires && account.auth.expires <= Date.now() + 60_000) throw new Error("这个账号的登录已过期；它来自只读来源（DeepSeek Harness 或桌面版），请在原处重新登录");
      return false;
    }
    const spent = account.auth.refresh;
    const cacheKey = `${this.config.magpieDir || ""}|${spent}`;
    const done = RENEWED.get(cacheKey);
    if (done && Date.now() - done.at < KEEP_RENEWED_MS) { account.auth = done.next; return done.next.access !== spent; }
    const running = INFLIGHT.get(cacheKey);
    if (running) { const next = await running; account.auth = next; return next.access !== spent; }
    const digest = createHash("sha256").update(String(spent)).digest("hex").slice(0, 16);
    const lockDir = this.config.accountLockDir || dataDir;
    const started = withLock(`${lockDir}/renew-${digest}.lock`, 60_000, async () => {
      // Re-read what another process saved while this waited for the lock.
      const fresh = listAccounts(this.config).find(a => a.id === account.id);
      if (fresh && fresh.auth.access && fresh.auth.access !== account.auth.access) {
        account.auth = fresh.auth;
        RENEWED.set(cacheKey, { next: fresh.auth, at: Date.now() });
        return account.auth;
      }
      const auth = account.auth;
      if (!force && auth.expires > Date.now() + 2 * 3600_000) return auth;
      const response = await this.fetch(this.origin + "/v2/plugin/auth/token/refresh", {
        method: "POST",
        headers: this.headers({ "X-Refresh-Token": auth.refresh, "X-Auth-Refresh-Source": "plugin" }),
        body: "{}"
      });
      const result = await response.json();
      if (!response.ok || result.code !== 0) throw new UpstreamError("刷新登录", response.status, result);
      const got = result.data;
      if (!got?.accessToken) throw new Error("刷新响应缺少 accessToken");
      const next = {
        ...auth, access: got.accessToken, refresh: got.refreshToken || auth.refresh,
        expires: got.expiresAt || Date.now() + got.expiresIn * 1000
      };
      if (!Number.isFinite(next.expires)) throw new Error("刷新响应缺少有效到期时间");
      for (const key of ["domain", "tokenType", "refreshExpiresAt"]) if (got[key] !== undefined) next[key] = got[key];
      if (got.refreshExpiresIn) next.refreshExpiresAt = Date.now() + got.refreshExpiresIn * 1000;
      // The refresh token is already spent upstream: keep the new one in memory
      // even if the write-back fails (the file moved, another process wrote it),
      // or the account would be dead with its replacement thrown away.
      account.auth = next;
      RENEWED.set(cacheKey, { next, at: Date.now() });
      if (this.save) {
        try { await saveAuth(account, next, spent); }
        catch (e) { if (!e.conflict) console.error("[workbuddy-pro] 新令牌未能写回，本次运行使用内存里的新令牌:", e.message); }
      }
      if (RENEWED.size > 64) RENEWED.delete(RENEWED.keys().next().value);
      return next;
    }).finally(() => INFLIGHT.delete(cacheKey));
    INFLIGHT.set(cacheKey, started);
    const next = await started;
    return next.access !== spent;
  }
}
