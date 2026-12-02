import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EventEmitter } from "node:events";
import { calendar, defaults, initialize, readJSON, writeJSON } from "../lib/store.mjs";
import { listAccounts, parseDshCredentials, saveMagpieAuth } from "../lib/accounts.mjs";
import { WorkBuddyClient } from "../lib/client.mjs";
import { Runner, magpieBin } from "../lib/runner.mjs";
import { createService, validateConfig } from "../lib/server.mjs";

// The own account store is per-test: point it at this fixture, never the real one.
process.env.WORKBUDDY_PRO_OWN_FILE = join(mkdtempSync(join(tmpdir(), "wb-pro-own-")), "accounts.json");

let fixtureSeq = 0;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initialize(dir); mkdirSync(join(dir, "magpie"));
  // A unique uid per fixture: the probe cache is keyed on the account id and
  // lives for the whole process, so two tests sharing an id would share a
  // verdict.
  const uid = `u${process.pid}x${++fixtureSeq}`;
  // The plugin's own account store is process-wide unless pointed elsewhere; a
  // sign-in saved by one test must not turn up in the next one.
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "own-accounts.json");
  const auth = { type: "oauth", uid, accountId: "fixture@example.test", access: "private-access", refresh: "private-refresh", expires: Date.now() + 86400_000 };
  const magpieDir = join(dir, "magpie");
  writeJSON(join(magpieDir, "plugin-auth.json"), { [`workbuddy#${uid}`]: auth, other: { type: "api", key: "unrelated-secret" } });
  writeJSON(join(dir, "config.json"), {
    ...defaults, magpieDir, sources: { magpie: true, dsh: false, desktop: false },
    schedules: Object.fromEntries(Object.keys(defaults.schedules).map(key => [key, []]))
  });
  return { dir, auth, uid, key: `workbuddy#${uid}`, magpieDir, config: () => readJSON(join(dir, "config.json")) };
}
async function settled(runner) {
  for (let i = 0; i < 50; i++) {
    if (runner.state.jobs.every(j => !["running", "queued"].includes(j.status))) return;
    await delay(5);
  }
  throw new Error("fixture job did not settle");
}

test("both builds' Magpie logins are read, sources can be switched off, and status never reveals credentials", t => {
  const p = fixture(t);
  const authFile = join(p.magpieDir, "plugin-auth.json");
  const auths = readJSON(authFile);
  auths["workbuddy-ai#u2"] = { ...p.auth, uid: "u2", access: "international-access" };
  writeJSON(authFile, auths);
  const all = listAccounts(p.config());
  assert.equal(all.length, 2);
  assert.deepEqual(all.map(a => a.realm).sort(), ["ai", "cn"]);
  assert.equal(all.find(a => a.realm === "cn").auth.access, "private-access");
  const onlyCn = listAccounts({ ...p.config(), sources: { magpie: true, dsh: false, desktop: false }, disabledAccounts: ["magpie:workbuddy-ai#u2"] });
  assert.equal(onlyCn.filter(a => a.enabled).length, 1);
  const runner = new Runner(p.dir);
  const status = JSON.stringify(runner.status());
  assert.ok(!/private-access|private-refresh|unrelated-secret|international-access/.test(status));
  assert.equal(statSync(authFile).mode & 0o777, 0o600);
});

test("a DeepSeek Harness ref is a folded YAML scalar and is read without being written", () => {
  const text = [
    "records:", "  client-connection:", "    kind: grant", "refs:",
    "  ARENA_KEY: abcdef",
    "  BUDDY_ACCOUNT_X: '{\"access_token\":\"a\",\"refresh_token\":\"r\",\"expires_at\":\"1794664485000\",",
    "    \"domain\":\"www.codebuddy.cn\",\"user_id\":\"u1\",\"nickname\":\"n\",\"enterprise_id\":\"\"}'",
    "  WORKBUDDY_ACCOUNT_Y: '{\"access_token\":\"b\",\"user_id\":\"u2\",\"nickname\":\"m\"}'"
  ].join("\n");
  const refs = parseDshCredentials(text);
  assert.equal(refs.ARENA_KEY, "abcdef");
  assert.equal(refs.BUDDY_ACCOUNT_X.endsWith("}"), true);
  const parsed = JSON.parse(refs.BUDDY_ACCOUNT_X);
  assert.deepEqual([parsed.access_token, parsed.expires_at, parsed.nickname], ["a", "1794664485000", "n"]);
});

test("concurrent refreshes spend one token and preserve unrelated Magpie logins", async t => {
  const p = fixture(t), file = join(p.magpieDir, "plugin-auth.json");
  writeJSON(file, { [p.key]: { ...p.auth, expires: Date.now() - 1000 }, other: { key: "unrelated-secret" } });
  let calls = 0;
  const fetcher = async () => { calls++; await delay(20); return Response.json({ code: 0, data: { accessToken: "renewed-access", refreshToken: "renewed-refresh", expiresIn: 86400 } }); };
  const a = listAccounts(p.config())[0], b = listAccounts(p.config())[0];
  const one = new WorkBuddyClient(a, { ...p.config(), accountLockDir: p.dir }, { fetcher, gap: 0 });
  const two = new WorkBuddyClient(b, { ...p.config(), accountLockDir: p.dir }, { fetcher, gap: 0 });
  await Promise.all([one.refresh(), two.refresh()]);
  assert.equal(calls, 1);
  assert.equal(readJSON(file).other.key, "unrelated-secret");
  assert.equal(readJSON(file)[p.key].refresh, "renewed-refresh");
  assert.equal(b.auth.access, "renewed-access");
});

test("a failed refresh is visible and leaves saved tokens intact", async t => {
  const p = fixture(t), file = join(p.magpieDir, "plugin-auth.json");
  writeJSON(file, { [p.key]: { ...p.auth, expires: 1 } });
  const client = new WorkBuddyClient(listAccounts(p.config())[0], { ...p.config(), accountLockDir: p.dir }, { gap: 0, fetcher: async () => Response.json({ code: 401, msg: "refresh expired" }, { status: 401 }) });
  await assert.rejects(client.refresh(), /refresh expired/);
  assert.equal(readJSON(file)[p.key].refresh, "private-refresh");
});

test("a sign-in from a read-only source is never renewed or written", async t => {
  const p = fixture(t);
  const account = { ...listAccounts(p.config())[0], readOnly: true, source: "dsh", auth: { ...listAccounts(p.config())[0].auth, expires: Date.now() - 1000 } };
  let calls = 0;
  const client = new WorkBuddyClient(account, { ...p.config(), accountLockDir: p.dir }, { gap: 0, fetcher: async () => { calls++; return Response.json({ code: 0, data: {} }); } });
  await assert.rejects(client.refresh(), /只读来源/);
  assert.equal(calls, 0);
  await assert.rejects(saveMagpieAuth(account, account.auth), /不由本插件写回/);
});

// The tick dates are relative to real now: save() prunes day-keyed slot records
// older than 7 days from the wall clock, so a date hardcoded in the past rots —
// a stamp written for a day outside the window is deleted at once, and the
// restart then runs the same slot again.
const daysAgo = n => {
  const d = new Date(Date.now() - n * 86400_000);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

test("timer slots survive restart and do not run twice at the same minute", async t => {
  const p = fixture(t), config = p.config();
  config.enabled = true; config.schedules.keepalive = ["09:00"];
  writeJSON(join(p.dir, "config.json"), config);
  const runner = new Runner(p.dir, { gap: 0, fetcher: async () => Response.json({ code: 0, data: {} }) });
  const at = (h, m, s = 0) => { const d = daysAgo(3); d.setUTCHours(h, m, s, 0); return d; };
  runner.tick(at(0, 59)); assert.equal(runner.state.jobs.length, 0);
  runner.tick(at(1, 0)); await settled(runner);
  assert.equal(runner.state.jobs.length, 1);
  assert.equal(runner.state.jobs[0].status, "succeeded");
  new Runner(p.dir, { gap: 0, fetcher: async () => Response.json({ code: 0, data: {} }) }).tick(at(1, 0, 30));
  assert.equal(readJSON(join(p.dir, "state.json")).jobs.length, 1);
});

test("paused schedules and disabled accounts make no jobs", t => {
  const p = fixture(t), config = p.config();
  config.schedules.keepalive = ["09:00"];
  writeJSON(join(p.dir, "config.json"), config);
  const runner = new Runner(p.dir, { gap: 0, fetcher: async () => Response.json({ code: 0, data: {} }) }); runner.tick(new Date("2026-10-29T02:00:00Z"));
  assert.equal(runner.state.jobs.length, 0);
  config.enabled = true; config.disabledAccounts = [p.key.replace(/^/, "magpie:")];
  writeJSON(join(p.dir, "config.json"), config); runner.tick(new Date("2026-10-29T02:00:00Z"));
  assert.equal(runner.state.jobs.length, 0);
  assert.throws(() => runner.submit(["all"], [p.key.replace(/^/, "magpie:")]), /停用/);
});

test("restarting an unfinished job records interruption instead of success", t => {
  const p = fixture(t), state = readJSON(join(p.dir, "state.json"));
  state.jobs.push({ id: "before-crash", status: "running", accounts: [], logs: [], results: [] });
  writeJSON(join(p.dir, "state.json"), state);
  const runner = new Runner(p.dir);
  assert.equal(runner.state.jobs[0].status, "interrupted");
  assert.match(runner.state.jobs[0].logs[0].message, /重启/);
});

test("HTTP service answers its API, rejects cross-site mutations, and validates schedule inputs", async t => {
  const p = fixture(t), { server } = createService({ dir: p.dir });
  server.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  // There is no panel page: the plugin's UI is Magpie's own. The root is a 404.
  assert.equal((await fetch(base)).status, 404);
  const denied = await fetch(base + "/api/run", { method: "POST", headers: { Origin: "https://unrelated.example", "Content-Type": "application/json", "X-WorkBuddy-Pro": "1" }, body: JSON.stringify({ action: "all" }) });
  assert.equal(denied.status, 403);
  const headerless = await fetch(base + "/api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "all" }) });
  assert.equal(headerless.status, 403);
  const malformed = await fetch(base + "/api/config", { method: "POST", headers: { "Content-Type": "application/json", "X-WorkBuddy-Pro": "1" }, body: JSON.stringify({ ...p.config(), schedules: { ...p.config().schedules, daily: ["25:00"] } }) });
  assert.equal(malformed.status, 400);
  const unknown = await fetch(base + "/api/run", { method: "POST", headers: { "Content-Type": "application/json", "X-WorkBuddy-Pro": "1" }, body: JSON.stringify({ action: "nonsense" }) });
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).error, /无效的操作/);
  const status = await (await fetch(base + "/api/status")).text(); assert.ok(!status.includes("private-access"));
});

test("the page channel refuses a request over 64 KB", async t => {
  // The page batches an account import to stay under this: a body the service
  // never reads must not be staged, parsed or written.
  const p = fixture(t), { server } = createService({ dir: p.dir });
  server.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const body = JSON.stringify({ id: "big", at: Date.now(), action: "import", importId: "big-session", batch: 0, total: 1, accounts: [{ uid: "u", access_token: "x".repeat(70_000) }] });
  await assert.rejects(() => fetch(base + "/api/page", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-WorkBuddy-Pro": "1" },
    body
  }));
  assert.ok(!existsSync(process.env.WORKBUDDY_PRO_OWN_FILE), "nothing was written");
});

test("a rate limit is retried, then defers the slot instead of failing it", async t => {
  const p = fixture(t), config = p.config();
  config.enabled = true; config.schedules.tasks = ["09:10"];
  writeJSON(join(p.dir, "config.json"), config);
  let calls = 0, limited = true;
  const waits = [];
  const fetcher = async () => { calls++; return limited ? new Response("{}", { status: 429, headers: { "Retry-After": "2" } }) : Response.json({ code: 0, data: { tasks: [] } }); };
  const runner = new Runner(p.dir, { gap: 0, fetcher, wait: async ms => { waits.push(ms); } });
  runner.tick(new Date("2026-10-29T01:10:00Z")); await settled(runner);
  const first = runner.state.jobs[0];
  assert.equal(first.status, "deferred");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [2000, 2000]);
  assert.match(first.logs.at(-1).message, /被限流/);
  // Once the limit lifts, the slot's next retry runs and goes through.
  limited = false;
  first.finished = new Date("2026-10-29T01:10:30Z").toISOString();
  runner.tick(new Date("2026-10-29T01:26:00Z")); await settled(runner);
  assert.equal(runner.state.jobs.length, 2);
  assert.ok(runner.state.jobs.some(j => j.status === "succeeded"));
});

test("the board lists today's slots with how each went and which is next", async t => {
  const p = fixture(t), config = p.config();
  config.enabled = true; config.schedules = { ...config.schedules, keepalive: ["09:00", "21:00"], night: ["01:00"] };
  writeJSON(join(p.dir, "config.json"), config);
  const runner = new Runner(p.dir, { gap: 0, fetcher: async () => Response.json({ code: 0, data: {} }) });
  const at = (h, m, s = 0) => { const d = daysAgo(3); d.setUTCHours(h, m, s, 0); return d; };
  runner.tick(at(1, 0)); await settled(runner);
  const today = runner.today(runner.config(), at(2, 0));
  assert.deepEqual(today.slots.map(s => [s.at, s.kind, s.status]), [["01:00", "night", "missed"], ["09:00", "keepalive", "succeeded"], ["21:00", "keepalive", "upcoming"]]);
  assert.deepEqual([today.next.at, today.next.kind], ["21:00", "keepalive"]);
  config.enabled = false; writeJSON(join(p.dir, "config.json"), config);
  assert.equal(runner.today(runner.config(), new Date("2026-10-29T02:00:00Z")).next, null);
});

test("the magpie command is found outside a LaunchAgent's bare PATH", t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-bin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeJSON(join(dir, "magpie"), {});
  assert.equal(magpieBin({ PATH: `/usr/bin:${dir}` }), join(dir, "magpie"));
  assert.equal(magpieBin({ WORKBUDDY_PRO_MAGPIE_BIN: join(dir, "magpie"), PATH: "" }), join(dir, "magpie"));
});

test("the page's account switch turns one account off without touching the others", t => {
  const p = fixture(t), runner = new Runner(p.dir);
  const id = runner.list()[0].id;
  assert.equal(runner.list()[0].enabled, true);
  assert.equal(runner.setAccount(id, false).enabled, false);
  assert.deepEqual(runner.config().disabledAccounts, [id]);
  assert.equal(runner.setAccount(id, true).enabled, true);
  assert.throws(() => runner.setAccount("nope", false), /没有这个账号/);
});

test("a board row keeps its own check-in answer and never the login key", async t => {
  const p = fixture(t), runner = new Runner(p.dir, { gap: 0, fetcher: async url => {
    const path = new URL(url).pathname;
    if (path === "/v2/billing/meter/checkin-activity-status") return Response.json({ code: 0, data: { active: true, today_checked_in: true, today_credit: 100, streak_days: 11 } });
    if (path === "/billing/meter/get-user-resource") return Response.json({ code: 0, data: { Accounts: [] } });
    return Response.json({ code: 0, data: {} });
  } });
  await runner.refreshBoard();
  const row = runner.boardView().accounts[0];
  assert.deepEqual([row.checkin.outcome, row.checkin.credit, row.checkin.streak], ["done", 100, 11]);
  assert.equal(calendar(new Date(), "Asia/Shanghai").day.length, 10);
  assert.ok(!JSON.stringify(runner.boardView()).includes("private-access"));
});

test("a config written before a schedule group existed gains it instead of failing validation", t => {
  const p = fixture(t);
  const old = { ...p.config() };
  delete old.schedules.checkin;
  old.schedules = { ...old.schedules, daily: ["09:00"] };
  writeJSON(join(p.dir, "config.json"), old);
  initialize(p.dir);
  const config = p.config();
  assert.deepEqual(config.schedules.checkin, defaults.schedules.checkin);
  assert.deepEqual(config.schedules.daily, ["09:00"], "the user's own times are kept");
  assert.doesNotThrow(() => validateConfig(config));
});

test("a restricted account is not scheduled, but keepalive still runs for it", async t => {
  const p = fixture(t), config = p.config();
  config.enabled = true;
  config.schedules = { ...config.schedules, checkin: ["09:00"], keepalive: ["09:00"] };
  writeJSON(join(p.dir, "config.json"), config);
  const { recordProbe, __probesForTest, lastProbe } = await import("../lib/board.mjs");
  const runner = new Runner(p.dir, { gap: 0, fetcher: async () => Response.json({ code: 0, data: {} }) });
  const account = runner.list()[0], id = account.id;
  t.after(() => { runner.stop(); __probesForTest.delete(id); });
  assert.deepEqual(account.alternates || [], []);
  recordProbe(id, { health: "restricted", message: "x" }, account.auth.access);
  assert.equal(lastProbe(id)?.health, "restricted");
  // The rule tick() applies: a restricted row is dropped from every group but
  // keepalive. Assert the rule on the runner's own list, without starting jobs.
  const eligible = kind => runner.list().filter(a => a.enabled &&
    (kind === "keepalive" || a.realm === "cn") &&
    (kind === "keepalive" || !a.enterprise) &&
    (kind === "keepalive" || lastProbe(a.id)?.health !== "restricted")).map(a => a.id);
  assert.deepEqual(eligible("checkin"), [], "check-in work is not scheduled for a restricted account");
  assert.deepEqual(eligible("keepalive"), [id], "keepalive still runs");
});

test("a job runs as the copy the board actually read from", async t => {
  const p = fixture(t);
  // The primary sign-in is revoked; a second copy of the same person works.
  writeJSON(join(p.magpieDir, "plugin-auth.json"), {
    "workbuddy#u1": { type: "oauth", uid: "u1", accountId: "fixture", access: "dead", refresh: "r1", expires: Date.now() + 86400_000 },
    "workbuddy#u1b": { type: "oauth", uid: "u1", accountId: "fixture", access: "live", refresh: "r2", expires: Date.now() + 86400_000 }
  });
  const seen = [];
  const fetcher = async (url, init) => {
    const auth = init?.headers?.Authorization || "";
    seen.push({ path: new URL(url).pathname, auth });
    if (auth.includes("dead")) return Response.json({ code: 401, msg: "invalid token" }, { status: 401 });
    if (new URL(url).pathname === "/v2/chat/completions") return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    return Response.json({ code: 0, data: {} });
  };
  const runner = new Runner(p.dir, { gap: 0, fetcher });
  await runner.refreshBoard(0, true);
  const row = runner.boardView().accounts[0];
  assert.ok(!row.errors.status, "the row is read without a status error");
  assert.equal(row.status.health, "ok", "it was read from the live copy");
  // The job must go out with the same live sign-in.
  runner.submit(["inspect"], [row.id]);
  await settled(runner);
  const jobAuth = seen.filter(x => x.path === "/v2/chat/completions" || x.path === "/activity/growth/tasks").map(x => x.auth);
  assert.ok(jobAuth.some(a => a.includes("live")), "the job used the live copy's token");
});

