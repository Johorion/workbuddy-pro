// WorkBuddy Pro: one plugin for both WorkBuddy builds, replacing the native
// provider plugin and folding in the account board and the growth-center
// automation (check-in, tasks, streak, travel) that used to live in a second
// companion plugin.
//
// Magpie calls every exported function once at load. Both provider factories
// below make sure the local service — the page's snapshot and buttons, and the
// tools — is running before returning the native hooks, so one package is the
// provider and the automation at the same time. There is deliberately no
// `default.server` here: a package that has one is a page host to magpie, and
// its named exports are then not registered as providers.
//
// The service is a separate process. Magpie restarts this plugin whenever the
// page saves its options, which is how a button reaches it; a growth run paces
// mini-program events 45 s apart and can last minutes, and a host restart must
// not cut it in half.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin } from "./lib/provider.mjs";
import { syncImportedAccounts } from "./lib/sync.mjs";
import { dataDir } from "./lib/store.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pageFile = join(here, "page", "data.js");
const DEFAULT_PORT = 3440;
// The page's option wins over the environment: magpie hands the saved port to
// each plugin call, and the page reads the same value.
let chosenPort = null;
const port = () => {
  if (chosenPort) return chosenPort;
  const fromEnv = Number(process.env.WORKBUDDY_PRO_PORT);
  return Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536 ? fromEnv : DEFAULT_PORT;
};
const usePort = options => {
  const given = Number(options?.port);
  if (Number.isInteger(given) && given > 0 && given < 65536) chosenPort = given;
};
const base = () => `http://127.0.0.1:${port()}`;

// One process per machine, started detached so it outlives the host that woke it.
let spawning = null, lastFailure = 0, lastError = "";
async function service() {
  if (await alive()) return base();
  // A child that died on a broken local file must not be respawned on every
  // button press; the error it printed is what the caller is shown.
  if (lastFailure && Date.now() - lastFailure < 30_000) throw new Error(lastError || "后台服务启动失败，稍后再试");
  if (!spawning) {
    spawning = (async () => {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const logFile = join(dataDir, "service.log");
      // Keep the log bounded: a crash loop would otherwise grow it forever.
      try { if (statSync(logFile).size > 1_000_000) renameSync(logFile, logFile + ".1"); } catch {}
      const log = openSync(logFile, "a", 0o600);
      // The host may be Node, Bun, or an Electron binary (magpie's window). Bun
      // runs this file as a script through its own binary; Electron needs
      // ELECTRON_RUN_AS_NODE to behave like Node; plain Node needs nothing.
      const runtime = process.versions.electron ? process.execPath : process.execPath;
      const env = childEnv();
      // Magpie hands its plugins a proxy via *_PROXY (its gateway's own local
      // one). Bun's fetch obeys those variables strictly; Node's ignores them.
      // That proxy is not meant for these direct vendor calls, and when it is
      // down every request fails with ECONNREFUSED or a 502 tunnel — while the
      // same code works outside the host. So the child gets none of them: an
      // explicit proxy in config.json is how a user asks for one.
      const child = spawn(runtime, [join(here, "lib", "server.mjs")], {
        detached: true, stdio: ["ignore", log, log],
        env
      });
      closeSync(log);
      child.on("error", e => { lastError = `后台服务启动失败：${e.message}`; });
      child.unref();
      for (let attempt = 0; attempt < 60; attempt++) {
        await delay(100);
        if (await alive()) { lastFailure = 0; lastError = ""; return base(); }
      }
      lastFailure = Date.now();
      lastError = `后台服务没有启动，看看 ${logFile}`;
      throw new Error(lastError);
    })().finally(() => { spawning = null; });
  }
  return spawning;
}

// The host's own proxy variables and NODE_USE_ENV_PROXY are for its gateway,
// not for these direct vendor calls: passed on, they make a working plugin fail
// whenever that proxy is busy or gone (measured: ECONNREFUSED and 502 tunnels
// from the plugin host while the same requests succeed outside it). The child
// is given a small, deliberate environment instead — an allow-list, so no
// variable the host adds later can reach it by accident. config.json's `proxy`
// is the only way to ask for a proxy.
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy",
  "MAGPIE_HTTPS_PROXY", "MAGPIE_https_proxy", "MAGPIE_HTTP_PROXY", "MAGPIE_http_proxy", "MAGPIE_ALL_PROXY", "MAGPIE_all_proxy",
  "NODE_USE_ENV_PROXY"];
const PASSTHROUGH = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ", "SHELL", "USER", "LOGNAME",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "WORKBUDDY_PRO_DIR", "WORKBUDDY_PRO_MAGPIE_DIR", "WORKBUDDY_PRO_DSH_FILE"];
// Magpie starts every plugin in one Bun process with its own *_PROXY variables
// pointing at a local middlebox. When that middlebox cannot reach the vendor,
// every request fails (ECONNRESET / 502) while the same request works outside
// the host — measured 2026-11-03: through that proxy all vendor hosts answered
// nothing, direct answered 200.
//
// The fix is scoped to the vendor hosts, not the process: deleting *_PROXY would
// silently break every OTHER plugin sharing this process (some do need the
// proxy). NO_PROXY names just the hosts this plugin talks to, so those go direct
// while everything else keeps the host's routing.
const DIRECT_HOSTS = ["copilot.tencent.com", "www.workbuddy.cn", "www.codebuddy.cn", "www.workbuddy.ai"];
function preferDirectForVendors() {
  const key = ["NO_PROXY", "no_proxy"].find(k => typeof process.env[k] === "string") || "NO_PROXY";
  const have = String(process.env[key] || "").split(",").map(x => x.trim()).filter(Boolean);
  const missing = DIRECT_HOSTS.filter(h => !have.includes(h));
  if (missing.length) process.env[key] = [...have, ...missing].join(",");
}

function childEnv() {
  const env = {};
  for (const key of PASSTHROUGH) if (process.env[key] !== undefined) env[key] = process.env[key];
  env.WORKBUDDY_PRO_PORT = String(port());
  // The worker talks to the same vendor hosts: keep them off the host's proxy
  // without removing the proxy for anything else it might be asked to reach.
  env.NO_PROXY = [...DIRECT_HOSTS, "localhost", "127.0.0.1"].join(",");
  env.no_proxy = env.NO_PROXY;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

async function alive() {
  try {
    const response = await fetch(base() + "/api/status", { signal: AbortSignal.timeout(1200) });
    if (!response.ok) return false;
    const value = await response.json();
    return !!(value && value.config);
  } catch { return false; }
}

async function call(path, body) {
  const root = await service();
  const response = await fetch(root + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "X-WorkBuddy-Pro": "1" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(120_000)
  });
  const text = await response.text();
  let value;
  try { value = JSON.parse(text); }
  catch { throw new Error(`${path}: HTTP ${response.status}，服务返回的不是 JSON`); }
  if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
  return value;
}

// The page's last request: magpie hands the saved options back on every load,
// and the service runs each request id once. The answer goes back through
// magpie's own toast (`client.tui.showToast`), which is the window's footer
// line — the page itself cannot reach magpie's UI, so this is the one channel
// that can tell a reader whether their click actually took effect.
const ACTION_TEXT = {
  enable: "已启用账号", disable: "已停用账号", logout: "已在 Magpie 里退出登录",
  config: "设置已保存", pause: "定时已暂停", resume: "定时已开启",
  "refresh-account": "账号状态已刷新", refresh: "正在刷新",
  import: "账号已导入", "own-remove": "已移除导入的账号", rescue: "本地救号完成"
};
// Removing one account. magpie's own `client.auth.remove({path:{id}})` takes a
// single sign-in out of plugin-auth.json; the CLI `magpie plugin logout
// <provider>` forgets **every** account of that provider.
//
// `slot` is the account's key in magpie's file. The first account of a build is
// kept under the provider's own id ("workbuddy-ai", no "#") and the rest under
// "workbuddy-ai#xxxx" — so an earlier guard here ("no #, fall back to the CLI")
// sent the first account's removal down the provider-wide path and took the
// whole build with it. There is no fallback any more: removing one row must
// never remove the others, so when the per-account call is unavailable this
// fails and says so instead of guessing.
async function removeSlot(client, slot) {
  const remove = client?.auth?.remove;
  if (typeof remove !== "function") throw new Error("这个 Magpie 版本不支持按账号移除；请在 Magpie 的 Providers 里操作");
  if (!slot) throw new Error("这个账号没有可移除的槽位；请在 Magpie 的 Providers 里操作");
  await remove({ path: { id: slot } });
  return slot;
}

async function forward(options, client) {
  if (!options?.request) return;
  const request = options.request;
  try {
    let removedSlot = "";
    // One account, one removal: taken out of magpie here, so the service must
    // NOT run its provider-wide logout afterwards — that would take the rest
    // of the build with it. The service is only asked to re-read the board.
    if (request.action === "logout") removedSlot = await removeSlot(client, request.slot);
    const root = await service();
    const response = await fetch(root + "/api/page", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-WorkBuddy-Pro": "1" },
      body: JSON.stringify(removedSlot ? { ...request, action: "refresh-removed", removed: removedSlot } : request)
    });
    const answer = await response.json().catch(() => null);
    // A page action (an import above all) may have changed the own store:
    // bring Magpie's provider store back in step now, so the imported rows are
    // selectable as provider accounts without waiting for the next reload.
    try {
      const syncedAccounts = await syncImportedAccounts(client);
      if (syncedAccounts.synced || syncedAccounts.updated) {
        console.log(`[workbuddy-pro] 已同步导入账号到供应商：新增 ${syncedAccounts.synced}，更新 ${syncedAccounts.updated}`);
      } else if (syncedAccounts.reason) {
        console.error(`[workbuddy-pro] ${syncedAccounts.reason}`);
      }
      if (syncedAccounts.errors?.length) {
        console.error(`[workbuddy-pro] 同步导入账号部分失败：${syncedAccounts.errors.join("；")}`);
      }
    } catch (e) { console.error("[workbuddy-pro] 同步导入账号到供应商失败:", e.message); }
    const note = removedSlot ? { ...answer, ok: true, removedSlot } : answer;
    const label = removedSlot ? "已移除账号" : ACTION_TEXT[request.action] || request.action;
    const toast = client?.tui?.showToast;
    if (typeof toast !== "function") return;
    // A per-account refresh carries the probe's own one-line verdict (the shape
    // the reference harness uses: "测试通过：<model> 正常返回" / "测试未通过 … — 原因"),
    // so the footer says what the account can do, not only that a click landed.
    const detail = note?.notice;
    if (note?.ok === false) await toast({ body: { title: `${label}失败`, message: String(note.error || "后台服务没有执行"), variant: "error" } });
    else if (detail?.tone === "warn") await toast({ body: { title: label, message: detail.text, variant: "warning" } });
    else {
      // An import's answer carries counts; the toast says what landed instead
      // of the generic "已生效".
      const imported = request.action === "import"
        ? `新增 ${Number(note?.added) || 0}，更新 ${Number(note?.replaced) || 0}${note?.problemCount ? `，跳过 ${note.problemCount}` : ""}`
        : request.action === "rescue"
          ? `救回 ${Number(note?.rescued) || 0}，健康 ${Number(note?.healthy) || 0}，失败 ${Number(note?.failed) || 0}`
          : "";
      await toast({ body: { title: label, message: detail?.text || imported || (removedSlot ? "这个账号的登录已从 Magpie 移除" : "已生效"), variant: "success" } });
    }
  } catch (e) {
    console.error("[workbuddy-pro]", e.message);
    try { await client?.tui?.showToast?.({ body: { title: "操作失败", message: e.message, variant: "error" } }); } catch {}
  }
}

// Magpie's own check-in hook runs once a Beijing day per account — the same
// rhythm the growth activities have. With `onCheckin` on, that moment also
// submits a round, so an account gets the day's rewards without waiting for the
// 09:00 slot. It submits rather than runs inline: the round paces itself (45 s a
// mini-program report) and a check-in answer must not wait minutes for it.
// Everything here is best-effort — a service that is not up yet, a config that
// cannot be read, or a refused request must never turn the check-in into a
// failure.
async function nudgeOnCheckin() {
  try {
    const status = await call("/api/status");
    if (status?.config?.onCheckin !== true) return;
    await call("/api/run", { action: "all" });
  } catch (e) {
    // Accounts check in together, so their hooks fire together: the first
    // submit wins and the runner refuses the rest with its own "已有任务正在
    // 执行或排队". That is the guard doing its job, not a fault — a debug line,
    // where any other failure still is an error.
    if (String(e.message || "").includes("已有任务正在执行或排队")) console.debug("[workbuddy-pro] 签到触发的执行已有一轮在跑，跳过:", e.message);
    else console.error("[workbuddy-pro] 签到触发的执行未成:", e.message);
  }
}

function withCheckinNudge(hooks) {
  const checkin = hooks?.auth?.checkin;
  if (typeof checkin !== "function") return hooks;
  hooks.auth.checkin = async (getAuth, provider) => {
    const out = await checkin(getAuth, provider);
    if (out?.outcome === "claimed" || out?.outcome === "done") nudgeOnCheckin().catch(() => {});
    return out;
  };
  return hooks;
}

const tools = {
  status: {
    description: "WorkBuddy Pro 的账号、执行记录与定时设置：两个版本（国内 / 国际）的登录账号都在这里，含余额、签到与任务状态。不会返回登录密钥。",
    args: { type: "object", properties: {}, additionalProperties: false },
    execute: () => call("/api/status")
  },
  run: {
    description: "启动 WorkBuddy Pro 的账号操作，返回执行编号，随后用 status 看结果。all 含每日签到、连登活跃、成长任务、猫猫旅行与连登福利（都是国内版的活动）；国际版没有成长中心与签到，只列出只读的等级任务。",
    args: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["all", "checkin", "activity", "tasks", "travel", "bonus", "night", "keepalive", "inspect"] },
        accounts: { type: "array", items: { type: "string" }, description: "status 返回的账号 id；不填代表全部已启用账号" }
      },
      required: ["action"], additionalProperties: false
    },
    execute: args => call("/api/run", args)
  },
  board: {
    description: "WorkBuddy Pro 的看板：两个版本各账号的账号状态（是否被上游限制/登录失效/额度用尽）、可用积分与作废时间、近 7 天用量；国内版另有签到、成长任务、猫猫旅行与连登。约每 10 分钟刷新；不会返回登录密钥。",
    args: { type: "object", properties: {}, additionalProperties: false },
    execute: () => call("/api/board")
  },
  schedules: {
    description: "查看或开关 WorkBuddy Pro 的定时执行。具体时段在本插件页面里调整；已开始的手动任务不受开关影响。",
    args: { type: "object", properties: { enabled: { type: "boolean" } }, additionalProperties: false },
    async execute(args) {
      const { config } = await call("/api/status");
      return args.enabled === undefined ? config : call("/api/config", { ...config, enabled: args.enabled });
    }
  }
};

// Both exports must be plain async functions: magpie takes every exported
// function as one plugin.
// The host starts every plugin with its own *_PROXY variables pointing at a
// local middlebox. Bun's fetch obeys them; when that middlebox cannot reach the
// vendor, every request (including magpie's own sign-in flow) fails with
// ECONNRESET / 502 while the same request works outside the host (measured
// 2026-11-03: socks->copilot 000, direct 200). Removing them for this process is
// the only way to make the provider's own browser sign-in work; the other
// plugins run in the same process, so the variables are restored right after the
// request instead of being deleted forever.
export async function workbuddy(input, options) {
  preferDirectForVendors();
  usePort(options);
  forward(options, input?.client);
  service().catch(e => console.error("[workbuddy-pro]", e.message));
  // Every load brings the provider store back in step with the imported
  // accounts (add-missing, idempotent) — this is also the heal after an app
  // restart. The one that matters for a fresh import runs inside forward(),
  // after the service has committed the rows.
  syncImportedAccounts(input?.client).catch(e => console.error("[workbuddy-pro] 同步导入账号到供应商失败:", e.message));
  const hooks = withCheckinNudge(await WorkBuddyAuthPlugin(input));
  return { ...hooks, tool: { ...(hooks.tool || {}), ...tools } };
}

export async function workbuddyAi(input, options) {
  preferDirectForVendors();
  usePort(options);
  forward(options, input?.client);
  service().catch(e => console.error("[workbuddy-pro]", e.message));
  syncImportedAccounts(input?.client).catch(e => console.error("[workbuddy-pro] 同步导入账号到供应商失败:", e.message));
  return WorkBuddyAIAuthPlugin(input);
}
