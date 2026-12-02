import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Runner } from "./runner.mjs";
import { dataDir, defaults, writeJSON } from "./store.mjs";
import { startServer } from "./service.mjs";

export function validateConfig(value) {
  if (typeof value.enabled !== "boolean" || typeof value.proxy !== "string" || typeof value.magpieDir !== "string") throw new Error("开关、代理或 Magpie 路径无效");
  if (value.proxy && !/^https?:\/\//.test(value.proxy)) throw new Error("代理需要 http:// 或 https:// 地址");
  new Intl.DateTimeFormat("en", { timeZone: value.timezone });
  if (!Array.isArray(value.disabledAccounts) || value.disabledAccounts.some(a => typeof a !== "string")) throw new Error("账号停用列表无效");
  if (!value.schedules || Object.keys(value.schedules).sort().join() !== Object.keys(defaults.schedules).sort().join()) throw new Error("定时任务类别无效");
  for (const times of Object.values(value.schedules)) {
    if (!Array.isArray(times) || times.length > 24 || times.some(t => typeof t !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t))) throw new Error("时间应为 HH:MM，每类最多 24 个；留空可关闭该类定时");
  }
  if (value.sources !== undefined) {
    if (typeof value.sources !== "object" || value.sources === null) throw new Error("账号来源无效");
    for (const [k, v] of Object.entries(value.sources)) if (!["magpie", "dsh", "desktop"].includes(k) || typeof v !== "boolean") throw new Error("账号来源无效");
  }
  return value;
}

export function createService({ dir = dataDir, runner = new Runner(dir) } = {}) {
  const handler = async (request, response) => {
    const send = (code, body) => {
      if (response.headersSent) { try { response.end(); } catch {} return; }
      response.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body));
    };
    try {
      const host = request.headers.host;
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host || "")) return send(403, { error: "只接受本机访问" });
      const origin = request.headers.origin;
      if (origin && ![`http://${host}`].includes(origin)) return send(403, { error: "拒绝跨站请求" });
      const url = new URL(request.url, `http://${host}`);
      if (request.method === "GET" && url.pathname === "/api/status") return send(200, runner.status());
      if (request.method === "GET" && url.pathname === "/api/board") return send(200, runner.boardView());
      // There is no panel page to serve: the plugin's UI is Magpie's own page.
      if (request.method !== "POST") return send(404, { error: "未知地址" });
      if (request.headers["x-workbuddy-pro"] !== "1" || !request.headers["content-type"]?.startsWith("application/json")) return send(403, { error: "缺少操作请求头" });
      const declared = Number(request.headers["content-length"]);
      if (Number.isFinite(declared) && declared > 65536) { request.destroy(); return; }
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 65536) { request.destroy(); return; }
      }
      const value = JSON.parse(body);
      if (url.pathname === "/api/run") {
        if (value.accounts !== undefined && (!Array.isArray(value.accounts) || value.accounts.some(a => typeof a !== "string"))) throw new Error("账号列表无效");
        return send(202, runner.submit(value.actions || [value.action], value.accounts));
      }
      if (url.pathname === "/api/config") {
        const config = validateConfig(value);
        writeJSON(`${dir}/config.json`, config);
        // The snapshot is what Magpie's page paints from; a saved switch must be
        // visible there now, not after the next ten-minute refresh.
        runner.publish();
        return send(200, config);
      }
      if (url.pathname === "/api/account") {
        if (typeof value.id !== "string" || typeof value.enabled !== "boolean") throw new Error("账号设置无效");
        return send(200, runner.setAccount(value.id, value.enabled));
      }
      if (url.pathname === "/api/cancel") { runner.cancel(value.id); return send(200, { cancelled: true }); }
      if (url.pathname === "/api/board") {
        // An explicit refresh is the user asking "is it still true?": it re-runs
        // the health probe instead of serving a verdict from the cache.
        runner.boardStale = true;
        runner.refreshBoard(0, true).catch(e => console.error(e));
        return send(202, runner.boardView());
      }
      // A request whose answer depends on work returns a promise: await it, or
      // the page and magpie's toast would serialise a Promise as {}.
      if (url.pathname === "/api/page") return send(200, await runner.pageRequest(value));
      return send(404, { error: "未知地址" });
    } catch (e) { send(400, { error: e.message }); }
  };
  return { server: createServer(handler), runner, handler };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // `node lib/server.mjs` is how the plugin host starts this service. It is a
  // background worker for the page and the tools, not a UI of its own.
  startServer({
    port: Number(process.env.WORKBUDDY_PRO_PORT || 3440),
    pageFile: fileURLToPath(new URL("../page/data.js", import.meta.url))
  }).then(info => {
    if (!info.listening) console.log(`WorkBuddy Pro 待命：${info.waiting ? "端口被占用，等它退出后接手" : info.error || "未能启动"}`);
  }).catch(e => { console.error("[workbuddy-pro]", e.message); process.exit(1); });
}
