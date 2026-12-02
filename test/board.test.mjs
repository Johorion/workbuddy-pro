import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, initialize, readJSON, writeJSON } from "../lib/store.mjs";
import { WorkBuddyClient } from "../lib/client.mjs";
import { summarize, usage, collect, taskBoard, pageBuild, allowance } from "../lib/board.mjs";
import { Runner } from "../lib/runner.mjs";

// The own account store is per-test: point it at this fixture, never the real one.
process.env.WORKBUDDY_PRO_OWN_FILE = join(mkdtempSync(join(tmpdir(), "wb-pro-own-")), "accounts.json");

const ok = data => Response.json({ code: 0, data });
const clientFor = serve => {
  const seen = [];
  const account = { id: "cn:u1", realm: "cn", name: "fixture", auth: { uid: "u1", access: "private-access", expires: Date.now() + 86400_000 } };
  const client = new WorkBuddyClient(account, defaults, { gap: 0, fetcher: async (url, init = {}) => {
    seen.push({ url, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return serve(new URL(url), seen.at(-1));
  } });
  return { account, client, seen };
};

test("packages merge by name, drop ended cycles and treat placeholder expiry as long-term", () => {
  const now = Date.parse("2026-10-29T12:00:00+08:00");
  const got = summarize([
    { PackageName: "活动赠送", CapacityRemain: 10, CapacitySize: 20, ExpiredTime: "2026-11-01 00:00:00" },
    { PackageName: "活动赠送", CapacityRemain: 5, CapacitySize: 5, ExpiredTime: "2026-10-30 00:00:00" },
    { PackageName: "活动赠送", CapacityRemain: 0, CapacitySize: 5, DeductionEndTime: Date.parse("2026-10-29T13:00:00+08:00") },
    { PackageName: "旧周期", CapacityRemain: 99, CapacitySize: 99, CycleEndTime: "2026-10-28 00:00:00" },
    { PackageName: "长期", CapacityRemain: 1, CapacitySize: 1, ExpiredTime: "2049-12-31 23:59:59" },
    { PackageName: "月度体验", CapacityRemain: 4, CapacitySize: 4, CycleEndTime: "2026-10-31 23:59:59", DeductionEndTime: Date.parse("2034-12-31T00:00:00Z") },
    { PackageName: "用完", CapacityRemain: 0, CapacitySize: 50 },
    { PackageName: "按扣费截止", CapacityRemain: 2, CapacitySize: 2, ExpiredTime: "", DeductionEndTime: Date.parse("2026-11-22T01:20:04+08:00") }
  ], now);
  assert.equal(got.balance, 22);
  assert.equal(got.size, 87);
  assert.deepEqual(got.packages.map(p => [p.name, p.balance, p.expires]), [
    ["活动赠送", 15, Date.parse("2026-10-30T00:00:00+08:00")], ["月度体验", 4, Date.parse("2026-10-31T23:59:59+08:00")],
    ["按扣费截止", 2, Date.parse("2026-11-22T01:20:04+08:00")], ["长期", 1, 0]
  ]);
});

test("usage pages past the 3000-row cap, deduplicates and keeps no prompt text", async () => {
  const row = (i, day) => ({ requestId: `r${i}`, model: i % 2 ? "glm" : "kimi", credit: 1, requestTime: `${day} 10:${String(i % 60).padStart(2, "0")}:00`, input: "private prompt" });
  const first = Array.from({ length: 3000 }, (_, i) => row(i, "2026-10-28"));
  const { client, seen } = clientFor((url, { body }) => ok({ total: 3001, data: body.startTime.endsWith("00:00:00") ? first : [first.at(-1), row(3000, "2026-10-29")] }));
  const got = await usage(client, "Asia/Shanghai", 7, new Date("2026-10-29T04:00:00Z"));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].body.startTime, "2026-10-28 10:59:00");
  assert.equal(got.count, 3001);
  assert.deepEqual(got.days.slice(-2).map(d => [d.date, d.credit]), [["2026-10-28", 3000], ["2026-10-29", 1]]);
  assert.equal(got.days.length, 7);
  assert.ok(!JSON.stringify(got).includes("private prompt"));
});

test("one failing part leaves the rest of an account's board readable", async () => {
  const { account, client } = clientFor(url => {
    if (url.pathname === "/billing/meter/get-user-resource") return ok({ Response: { Data: { Accounts: [{ PackageName: "赠送", CapacityRemain: 3, CapacitySize: 3 }] } } });
    if (url.pathname === "/billing/meter/get-user-request-usage") return Response.json({ code: 403, msg: "denied" }, { status: 403 });
    if (url.pathname === "/activity/growth/buddy/info") return ok({ buddy: { name: "团子" } });
    if (url.pathname === "/activity/growth/buddy/travel/status") return ok({ state: "traveling", location: { name: "咖啡馆" }, depart_at: 100, arrive_at: 200, daily_limit_reached: false });
    if (url.pathname === "/activity/growth/streak") return ok({ streak: { days: 8, next_tier: "14d", next_tier_remaining: 6 }, makeup_cards: { balance: 1 }, redemption_status: { tiers: [{ tier: "14d", days: 14, credit: 50, energy: 3 }] } });
    if (url.pathname === "/billing/meter/get-enterprise-user-usage") return ok({ credit: 597.21, limitNum: 2000, cycleStartTime: "2026-10-01 00:00:00", cycleResetTime: "2026-11-01 00:00:00" });
    if (url.pathname === "/activity/growth/heatmap") return ok({ today: { date: "2026-10-29", is_active: true } });
    if (url.pathname === "/v2/activity/growth/energy") return ok({ balance: 30, total_earned: 110, total_consumed: 80 });
    if (url.pathname === "/activity/growth/lottery/summary") return ok({ chances: 1 });
    if (url.pathname === "/activity/growth/buddy/list") return ok({ buddies: [{ name: "团子", rarity: "R", current_buddy: true }, { name: "暗影", rarity: "SR" }] });
    throw new Error("unexpected endpoint " + url.pathname);
  });
  const row = await collect(account, client, defaults);
  assert.equal(row.balance.balance, 3);
  assert.match(row.errors.usage, /denied/);
  assert.deepEqual(row.travel, { state: "traveling", name: "团子", location: "咖啡馆", departAt: 100_000, arriveAt: 200_000, limitReached: false, reward: 0 });
  assert.deepEqual(row.streak, { days: 8, makeupCards: 1, active: true, nextTier: { days: 14, remaining: 6, credit: 50, energy: 3 } });
  assert.deepEqual(row.growth, { energy: 30, earned: 110, spent: 80, draws: 1, buddies: 2, rarity: { R: 1, SR: 1 }, current: ["团子"] });
  assert.match(row.errors.tasks, /unexpected endpoint/);
  const enterprise = await collect({ ...account, enterprise: true }, client, defaults);
  assert.equal(enterprise.travel, undefined);
  assert.deepEqual(enterprise.balance.packages, [{ name: "企业月度额度", balance: 1402.79, size: 2000, expires: Date.parse("2026-11-01T00:00:00+08:00"), resets: true }]);
  assert.equal(row.balance.balance, 3, "a personal account never reads the enterprise meter");
});

test("page snapshot carries no credentials and each page request runs once", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-plus-board-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initialize(dir); mkdirSync(join(dir, "magpie"));
  writeJSON(join(dir, "magpie", "plugin-auth.json"), { "workbuddy#u1": { type: "oauth", uid: "u1", accountId: "fixture", access: "private-access", refresh: "private-refresh", expires: Date.now() + 86400_000 } });
  writeJSON(join(dir, "config.json"), { ...defaults, magpieDir: join(dir, "magpie"), sources: { magpie: true, dsh: false, desktop: false } });
  const pageFile = join(dir, "page", "data.js");
  const runner = new Runner(dir, { gap: 0, fetcher: async url => ({
    "/billing/meter/get-user-resource": ok({ Accounts: [] }), "/billing/meter/get-user-request-usage": ok({ data: [] }),
    "/activity/growth/buddy/info": ok({ buddy: {} }), "/activity/growth/streak": ok({ streak: { days: 1 } }),
    "/v2/plugin/auth/token/refresh": Response.json({ code: 1 })
  })[new URL(url).pathname] ?? Response.json({ code: 0, data: {} }) }, { pageFile });
  await runner.refreshBoard();
  const page = readFileSync(pageFile, "utf8");
  assert.match(page, /globalThis\.WBPRO = /);
  assert.ok(!/private-access|private-refresh/.test(page));
  const build = page.match(/"build":"([0-9a-f]{12})"/)?.[1];
  assert.ok(build, "snapshot carries the page fingerprint");
  writeFileSync(join(dir, "page", "board.js"), "// updated");
  assert.notEqual(pageBuild(join(dir, "page"), "data.js"), build);
  assert.equal(runner.boardView().accounts[0].travel.state, "none");


  const request = { id: "a1", action: "resume", at: Date.now() };
  assert.equal(runner.pageRequest(request).ok, true);
  assert.equal(readJSON(join(dir, "config.json")).enabled, true);
  writeJSON(join(dir, "config.json"), { ...runner.config(), enabled: false });
  runner.pageRequest(request); // Magpie restarting with the same options
  assert.equal(readJSON(join(dir, "config.json")).enabled, false);
  assert.match(runner.pageRequest({ id: "a2", action: "pause", at: Date.now() - 3600_000 }).error, /过期/);
  assert.match(runner.pageRequest({ id: "a3", action: "nonsense", at: Date.now() }).error, /无效的操作/);
  assert.match(runner.pageRequest({ id: "a4", action: "enable", at: Date.now() }).error, /没有这个账号/);
  // One account's own refresh is a named action, not a job.
  assert.match(runner.pageRequest({ id: "a5", action: "refresh-account", account: "nope", at: Date.now() }).error, /没有这个账号/);
});

// The page paints its settings form from `globalThis.WBPRO.config`, which is
// this snapshot. A subset that leaves a switch out shows every install as off —
// and the next save then writes that "off" back over a hand-set value.
test("the page's snapshot carries the check-in switch it paints", t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-plus-oncheckin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initialize(dir);
  writeJSON(join(dir, "config.json"), { ...defaults, magpieDir: join(dir, "magpie"), onCheckin: true });
  const pageFile = join(dir, "page", "data.js");
  const runner = new Runner(dir, {}, { pageFile });
  assert.equal(runner.boardView().config.onCheckin, true, "the view says what the config says");
  runner.publish();
  assert.match(readFileSync(pageFile, "utf8"), /"onCheckin":true/, "and the file the page reads has it");
  // An install that never touched it is off, not undefined.
  writeJSON(join(dir, "config.json"), { ...defaults, magpieDir: join(dir, "magpie") });
  assert.equal(new Runner(dir, {}, { pageFile }).boardView().config.onCheckin, false);
});

test("one account's refresh re-reads that row and leaves the others alone", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-plus-one-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initialize(dir); mkdirSync(join(dir, "magpie"), { recursive: true });
  const expires = Date.now() + 86400_000;
  writeJSON(join(dir, "magpie", "plugin-auth.json"), {
    "workbuddy#u1": { type: "oauth", uid: "u1", accountId: "fixture", access: "a1", refresh: "r1", expires },
    "workbuddy#u2": { type: "oauth", uid: "u2", accountId: "fixture", access: "a2", refresh: "r2", expires }
  });
  writeJSON(join(dir, "config.json"), { ...defaults, magpieDir: join(dir, "magpie"), sources: { magpie: true, dsh: false, desktop: false } });
  let calls = 0;
  const runner = new Runner(dir, { gap: 0, fetcher: async url => {
    calls++;
    return ({
      "/billing/meter/get-user-resource": ok({ Accounts: [] }),
      "/billing/meter/get-user-request-usage": ok({ data: [] }),
      "/activity/growth/buddy/info": ok({ buddy: {} }),
      "/activity/growth/streak": ok({ streak: { days: 1 } })
    })[new URL(url).pathname] ?? Response.json({ code: 0, data: {} });
  } });
  const board = await runner.refreshBoard(0, true);
  assert.equal(board.accounts.length, 2);
  const before = runner.board.accounts;
  const other = before.find(a => a.id !== board.accounts[0].id);
  const callsAt = calls;
  const row = await runner.refreshOne(board.accounts[0].id);
  assert.ok(calls > callsAt, "the asked-for account was actually read again");
  assert.equal(runner.board.accounts.length, 2, "the other row is not dropped");
  assert.equal(runner.board.accounts.find(a => a.id === other.id), other, "the other row is the same object, not re-read");
  assert.equal(row.id, board.accounts[0].id);
});

test("task board puts claimable first, then what the scheduler does, then manual tasks", () => {
  const now = Date.parse("2026-10-29T12:00:00+08:00");
  const got = taskBoard([
    { task_code: "wb_wechat_oa_subscribe_task", title: "关注公众号", accept_status: "accepted", progress: { current: 0, target: 1 }, reward_credit: 100 },
    { task_code: "chat_5", title: "聊天 5 次", accept_status: "accepted", progress: { current: 2, target: 5 }, reward_credit: 100, valid_end: "2026-11-02T23:59:00+08:00" },
    { task_code: "skill_1", title: "尝鲜技能", accept_status: "accepted", progress: { current: 1, target: 1 }, reward_credit: 50 },
    { task_code: "template_5", title: "已领", accept_status: "claimed", progress: { current: 5, target: 5 }, reward_credit: 100 },
    { task_code: "expert_5", title: "已过期", accept_status: "accepted", progress: { current: 0, target: 5 }, valid_end: "2026-10-01T00:00:00+08:00" }
  ], now);
  assert.equal(got.total, 4);
  assert.equal(got.claimed, 1);
  assert.equal(got.credit, 250);
  assert.deepEqual(got.open.map(t => [t.title, t.state]), [["尝鲜技能", "claimable"], ["聊天 5 次", "auto"], ["关注公众号", "manual"]]);
  assert.match(got.open[2].note, /公众号/);
});

test("an enterprise allowance is what's left of the month, and none when it grants nothing", () => {
  assert.deepEqual(allowance({ credit: 2100, limitNum: 2000, cycleResetTime: "2026-11-01 00:00:00" }), { balance: 0, size: 2000, used: 2100, resets: Date.parse("2026-11-01T00:00:00+08:00"), packages: [] });
  assert.equal(allowance({ credit: 3, limitNum: 0 }), null);
  assert.equal(allowance(null), null);
});

test("the international build is read without any China-only section", async () => {
  const seen = [];
  const account = { id: "ai:u1", realm: "ai", name: "国际", auth: { uid: "u1", access: "a", expires: Date.now() + 86400_000 } };
  const client = new WorkBuddyClient(account, defaults, { gap: 0, fetcher: async (url, init = {}) => {
    const path = new URL(url).pathname;
    seen.push(path);
    if (path === "/v2/chat/completions") return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    if (path === "/activity/growth/tasks") return ok({ tasks: [{ code: "first_chat", title: "完成一次对话", status: "available" }] });
    if (path === "/billing/meter/get-user-resource") return ok({ Response: { Data: { Accounts: [] } } });
    if (path === "/billing/meter/get-user-request-usage") return ok({ data: [] });
    return ok({});
  } });
  const row = await collect(account, client, defaults);
  assert.equal(row.checkin, undefined, "no check-in for this build");
  assert.equal(row.travel, undefined);
  assert.equal(row.streak, undefined);
  assert.equal(row.growth, undefined);
  assert.equal(row.tasks.level, true, "its list is the client-recorded level family");
  assert.equal(row.status.health, "ok");
  // nothing China-only was asked for
  assert.ok(!seen.some(p => /checkin|heatmap|streak|buddy|lottery|energy|check-gift|compensation/.test(p)), seen.join(", "));
});

test("a China account gains the check-in and the Buddy sections the AI build lacks", async () => {
  const account = { id: "cn:u1", realm: "cn", name: "国内", auth: { uid: "u1", access: "a", expires: Date.now() + 86400_000 } };
  const client = new WorkBuddyClient(account, defaults, { gap: 0, fetcher: async (url) => {
    const path = new URL(url).pathname;
    if (path === "/v2/chat/completions") return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    if (path === "/v2/activity/growth/tasks") return ok({ tasks: [] });
    if (path === "/billing/meter/get-user-resource") return ok({ Response: { Data: { Accounts: [] } } });
    if (path === "/billing/meter/get-user-request-usage") return ok({ data: [] });
    if (path === "/v2/billing/meter/checkin-activity-status") return ok({ active: true, today_checked_in: true, today_credit: 50 });
    if (path === "/activity/growth/buddy/info") return ok({ buddy: {} });
    return ok({ cells: [], streak: { days: 2 }, chances: 0, buddies: [] });
  } });
  const row = await collect(account, client, defaults);
  assert.deepEqual([row.checkin.outcome, row.checkin.credit], ["done", 50]);
  assert.ok(row.travel && row.streak && row.growth, "the China build's sections are all read");
  assert.equal(row.tasks.level, undefined);
});

// The answer to one account's refresh must carry the verdict, not a placeholder
// written before the read: magpie's toast shows exactly this text.
test("a per-account refresh answers with the probe notice, not 'ok' before it ran", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-plus-notice-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initialize(dir); mkdirSync(join(dir, "magpie"), { recursive: true });
  writeJSON(join(dir, "magpie", "plugin-auth.json"), {
    "workbuddy#n1": { type: "oauth", uid: "n1", accountId: "fixture", access: "a1", refresh: "r1", expires: Date.now() + 86400_000 }
  });
  writeJSON(join(dir, "config.json"), { ...defaults, magpieDir: join(dir, "magpie"), sources: { magpie: true, dsh: false, desktop: false } });
  const runner = new Runner(dir, { gap: 0, fetcher: async url => {
    const path = new URL(url).pathname;
    if (path === "/v2/chat/completions") return Response.json({ code: 11140, msg: "request illegal" }, { status: 403 });
    if (path === "/billing/meter/get-user-resource") return ok({ Accounts: [] });
    if (path === "/billing/meter/get-user-request-usage") return ok({ data: [] });
    if (path === "/activity/growth/buddy/info") return ok({ buddy: {} });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 } });
    return Response.json({ code: 0, data: {} });
  } });
  const id = runner.list()[0].id;
  const answer = await runner.pageRequest({ id: "n-a1", action: "refresh-account", account: id, at: Date.now() });
  assert.equal(answer.ok, true);
  assert.equal(answer.notice.tone, "warn", "a restricted account is not reported as a pass");
  assert.match(answer.notice.text, /^测试未通过：.*账号存在异常行为/);
  // and the same answer was left in the snapshot the page reads
  assert.equal(runner.boardView().request.notice.text, answer.notice.text);
});
