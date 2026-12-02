// The local service. It owns the job queue, the schedule ticks, the board
// snapshot and the HTTP endpoints; this file is what `node lib/server.mjs`
// starts, and what the plugin spawns detached so a host restart cannot cut a
// run in half.
import { createServer } from "node:http";
import { join } from "node:path";
import { dataDir } from "./store.mjs";
import { Runner } from "./runner.mjs";
import { createService } from "./server.mjs";

const DEFAULT_PORT = 3440;

// The host that starts this service hands down its own proxy variables and
// NODE_USE_ENV_PROXY (its gateway's local proxy). Those are for the gateway,
// not for these direct vendor calls: with them set, a proxy that is busy or
// gone turns every request into ECONNREFUSED or a 502 tunnel, while the same
// requests succeed outside the host. They are removed here, in the service
// process itself, so it does not matter which copy of the plugin spawned it.
// A proxy a user really wants is `proxy` in config.json, which is passed to
// fetch explicitly.
const HOST_PROXY = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy",
  "MAGPIE_HTTPS_PROXY", "MAGPIE_https_proxy", "MAGPIE_HTTP_PROXY", "MAGPIE_http_proxy", "MAGPIE_ALL_PROXY", "MAGPIE_all_proxy",
  "NODE_USE_ENV_PROXY"];
for (const key of HOST_PROXY) delete process.env[key];

export function startServer({ port = DEFAULT_PORT, pageFile, dir = dataDir } = {}) {
  return new Promise(resolve => {
    const server = createServer();
    let resolved = false, waiting = false, interval = null, runner = null, bound = null;
    const finish = info => { if (!resolved) { resolved = true; resolve(info); } };
    const listen = () => { try { server.listen(port, "127.0.0.1"); } catch (e) { console.error("[workbuddy-pro] service:", e.message); finish({ port, listening: false, error: e.message }); } };

    server.on("error", e => {
      if (e.code !== "EADDRINUSE") { console.error("[workbuddy-pro] service:", e.message); finish({ port, listening: false, error: e.code || e.message }); return; }
      if (!waiting) console.log(`[workbuddy-pro] 端口 ${port} 已被占用，本进程待命，等它退出后接手`);
      waiting = true;
      finish({ port, listening: false, waiting: true });
      setTimeout(listen, 5000).unref?.();
    });

    server.on("request", (request, response) => {
      if (!bound) { response.writeHead(503, { "Content-Type": "application/json" }); response.end(JSON.stringify({ error: "服务正在启动" })); return; }
      bound(request, response);
    });

    server.on("listening", () => {
      waiting = false;
      if (!runner) {
        // The runner is made only once the port is ours: making one marks any
        // in-flight job of this directory interrupted, which must not happen to a
        // service that is still serving.
        runner = new Runner(dir, {}, { pageFile });
        bound = createService({ dir, runner }).handler;
        const beat = () => {
          // Nothing a bad local file or a refused request does may kill the
          // process: a dead service leaves a stale board and no schedule.
          try { runner.tick(); }
          catch (e) { console.error("[workbuddy-pro] tick:", e.message); }
          runner.refreshBoard(10 * 60_000).catch(e => console.error("[workbuddy-pro] board:", e.message));
        };
        interval = setInterval(beat, 30_000);
        interval.unref?.();
        beat();
      }
      // A takeover after waiting reports the port too: the first caller only got
      // "waiting", so this answer is what tells it the service is up.
      finish({ port, listening: true, runner });
      console.log(`[workbuddy-pro] listening on http://127.0.0.1:${port}`);
    });

    // A graceful stop: no new job is taken, the ones in flight finish, and only
    // then is the port released. Killing on the first SIGTERM let a second
    // process take the port while the first still had a job running, and both
    // would then schedule the same account.
    const drain = signal => {
      console.log(`[workbuddy-pro] ${signal}：停止接单，等在跑的作业结束后退出`);
      if (interval) { clearInterval(interval); interval = null; }
      const deadline = Date.now() + 120_000;
      const wait = () => {
        if (!runner || runner.idle() || Date.now() > deadline) {
          if (runner && !runner.idle()) runner.stop();
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 5000).unref?.();
          return;
        }
        setTimeout(wait, 250).unref?.();
      };
      wait();
    };
    process.once("SIGTERM", () => drain("SIGTERM"));
    process.once("SIGINT", () => drain("SIGINT"));

    listen();
  });
}
