import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, initialize, readJSON, writeJSON, calendar } from "../lib/store.mjs";
import { WorkBuddyClient } from "../lib/client.mjs";
import { PROBE_TTL_MS } from "../lib/status.mjs";
import { perform, MP_CHAT_GAP_MS, MP_CHAT_JITTER_MS, MP_POLL_MS, SETTLE_MS, LOTTERY_CAP } from "../lib/engine.mjs";

// The own account store is per-test: point it at this fixture, never the real one.
process.env.WORKBUDDY_PRO_OWN_FILE = join(mkdtempSync(join(tmpdir(), "wb-pro-own-")), "accounts.json");

const ok = data => Response.json({ code: 0, data });
const SSE_ID = "0123456789abcdef0123456789abcdef";
const sse = () => new Response(`data: {"id":"${SSE_ID}","object":"chat.completion.chunk"}\n\n`, { headers: { "content-type": "text/event-stream" } });
function fixture(t, serve, realm = "cn") {
  const dir = mkdtempSync(join(tmpdir(), "wb-plus-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initialize(dir);
  const account = { id: `${realm}:u1`, realm, name: "fixture", auth: { uid: "u1", access: "secret-token", refresh: "secret-refresh", expires: Date.now() + 86400_000 }, source: "magpie", file: join(dir, "auth.json"), key: `${realm}:u1` };
  writeJSON(account.file, { [account.id]: account.auth });
  const state = readJSON(join(dir, "state.json")), seen = [], logs = [];
  const config = { ...defaults };
  const client = new WorkBuddyClient(account, config, { gap: 0, wait: async () => {}, fetcher: async (url, init = {}) => {
    const path = new URL(url).pathname;
    seen.push({ path, body: init.body === undefined ? undefined : JSON.parse(init.body), headers: init.headers });
    return serve(path, seen.at(-1), seen);
  } });
  // Timers are compressed for tests: production defaults are 45s/3s/4s.
  const context = { account, config, state, log: message => logs.push(message), checkpoint() {}, pollDelay: 0, settleMs: 0,
    mpChatGapMs: 0, mpJitterMs: 0, mpActionGapMs: 0, mpPollMs: 0, signal: new AbortController().signal };
  return { run: action => perform(action, client, context), client, context, state, seen, logs };
}

test("all claims the daily check-in once, then runs the growth chain", async t => {
  const p = fixture(t, path => {
    if (path === "/v2/report") return ok({});
    if (path === "/v2/billing/meter/checkin-activity-status") return ok({ active: true, today_checked_in: false });
    if (path === "/v2/billing/meter/daily-checkin") return ok({ credit: 100, streak_days: 3 });
    if (path === "/v2/activity/growth/tasks" || path === "/activity/growth/tasks") return ok({ tasks: [] });
    if (path === "/v2/chat/completions") return sse();
    if (path === "/activity/growth/buddy/travel/status") return ok({ state: "traveling" });
    if (path === "/activity/growth/heatmap") return ok({ cells: [], today: { is_active: true } });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 } });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 0 });
    if (["/billing/meter/check-gift-claimed", "/billing/meter/compensation-status"].includes(path)) return ok({ active: false, claimed: false, credit_num: 0 });
    throw new Error("unexpected endpoint " + path);
  });
  const result = await p.run("all");
  assert.deepEqual(Object.keys(result), ["checkin", "activity", "tasks", "travel", "bonus"]);
  assert.equal(result.checkin.outcome, "claimed");
  assert.equal(p.seen.filter(r => r.path.endsWith("/daily-checkin")).length, 1);
  // The activity job uses one real short chat before checking the streak.
  assert.ok(p.seen.some(r => r.path === "/v2/chat/completions"));
});

test("a second all in the same day does not claim the check-in again", async t => {
  let claims = 0;
  const p = fixture(t, path => {
    if (path === "/v2/report") return ok({});
    if (path === "/v2/billing/meter/checkin-activity-status") return ok({ active: true, today_checked_in: claims > 0 });
    if (path === "/v2/billing/meter/daily-checkin") { claims++; return ok({ credit: 100 }); }
    if (path === "/v2/activity/growth/tasks" || path === "/activity/growth/tasks") return ok({ tasks: [] });
    if (path === "/v2/chat/completions") return sse();
    if (path === "/activity/growth/buddy/travel/status") return ok({ state: "traveling" });
    if (path === "/activity/growth/heatmap") return ok({ cells: [], today: { is_active: true } });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 } });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 0 });
    if (["/billing/meter/check-gift-claimed", "/billing/meter/compensation-status"].includes(path)) return ok({ active: false, claimed: false, credit_num: 0 });
    throw new Error("unexpected endpoint " + path);
  });
  await p.run("checkin");
  const again = await p.run("checkin");
  assert.equal(again.outcome, "done");
  assert.equal(claims, 1);
});

test("the international build has no check-in, no growth centre, and never touches China-only activities", async t => {
  const p = fixture(t, path => {
    if (path === "/activity/growth/tasks") return ok({ tasks: [{ code: "first_chat", title: "完成一次对话", status: "available" }] });
    throw new Error("unexpected endpoint " + path);
  }, "ai");
  // Its one list is the client-recorded level family: read, never written.
  const tasks = await p.run("tasks");
  assert.equal(tasks.checked, 1);
  assert.deepEqual(tasks.open, ["first_chat"]);
  assert.equal(tasks.reason, "ai");
  for (const action of ["checkin", "activity", "travel", "bonus", "night"]) {
    const got = await p.run(action);
    assert.deepEqual(got, { skipped: true, reason: "ai" }, action);
  }
  // Nothing China-only, and above all no check-in call: this build has none.
  assert.ok(!p.seen.some(r => /checkin|daily-checkin|growth\/(heatmap|streak|buddy|lottery|energy)|check-gift|compensation/.test(r.path)),
    p.seen.map(r => r.path).join(", "));
});

test("a restricted account is skipped instead of being sent work it will refuse", async t => {
  const p = fixture(t, path => {
    if (path === "/v2/chat/completions") return Response.json({ code: 11140, msg: "request illegal" }, { status: 403 });
    if (path === "/v2/billing/meter/checkin-activity-status") return ok({ active: true, today_checked_in: false });
    if (path === "/v2/billing/meter/daily-checkin") return ok({ credit: 100 });
    if (path.endsWith("/tasks")) return ok({ tasks: [] });
    throw new Error("unexpected endpoint " + path);
  });
  // A probe marks the account restricted; the engine then refuses to run.
  const { __probesForTest } = await import("../lib/board.mjs");
  __probesForTest.set(p.context.account.id, { at: Date.now(), value: { health: "restricted", message: "账号存在异常行为，已被限制使用" } });
  t.after(() => __probesForTest.delete(p.context.account.id));
  // Check-in is a meter call, not a chat: a restricted account can still take
  // that credit, so it must run.
  const got = await p.run("checkin");
  assert.equal(got.outcome, "claimed", "a restricted account still claims its daily credits");
  // The chat-dependent work is what gets skipped, with the reason and the fix.
  const asked = await p.run("tasks");
  assert.equal(asked.skipped, true);
  assert.equal(asked.reason, "restricted");
  assert.ok(p.logs.some(l => /被上游限制/.test(l) && /申诉/.test(l)));
  // An expired verdict no longer blocks anything.
  __probesForTest.set(p.context.account.id, { at: Date.now() - PROBE_TTL_MS - 1, value: { health: "restricted" } });
  const again = await p.run("tasks");
  assert.notEqual(again.skipped, true, "an expired verdict no longer blocks");
});

test("an accepted report with zero upstream progress is never claimed", async t => {
  const task = { task_code: "create_canvas", title: "创建设计任务", task_type: "single", accept_status: "not_accepted", progress: { current: 0, target: 1 } };
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [task] });
    if (path.endsWith("/accept")) return ok({ results: [{ task_code: task.task_code, status: "accepted" }] });
    if (path === "/v2/report") return ok({});
    if (path === "/v2/chat/completions") return sse();
    throw new Error("unexpected " + path);
  });
  await p.run("tasks"); await p.run("tasks");
  assert.equal(p.seen.filter(r => r.path === "/v2/report").length, 1);
  assert.ok(p.logs.some(s => s.includes("尚未达成，未领奖")));
  assert.ok(!p.seen.some(r => r.path.endsWith("/claim")));
});

test("canvas reports the full chat + canvas chain with a desktop fingerprint", async t => {
  const task = { task_code: "create_canvas", task_type: "single", accept_status: "accepted", progress: { current: 0, target: 1 } };
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [task] });
    if (path === "/v2/report") return ok({});
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  const body = p.seen.find(r => r.path === "/v2/report").body;
  assert.ok(Array.isArray(body));
  const codes = body.map(e => e.eventCode);
  for (const code of ["agent_task_created", "chat_request_send", "wbx_design_canvas_task_create", "wbx_design_canvas_open"]) assert.ok(codes.includes(code), code);
  assert.equal(body[0].userId, "u1");
  assert.equal(body[0].extName, "workbuddy-desktop");
  assert.ok(body[0].machineId.length > 0);
});

test("first_buddy adopts via agreement then first, and runs before dependent accepts", async t => {
  const first = { task_code: "first_buddy", task_type: "auto", accept_status: "not_accepted", progress: { current: 0, target: 1 } };
  const second = { task_code: "create_canvas", task_type: "single", accept_status: "not_accepted", progress: { current: 0, target: 1 } };
  let buddy = false;
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/tasks")) return ok({ tasks: [second, first].map(task => ({ ...task, accept_status: task.task_code === "first_buddy" && buddy ? "completed" : task.accept_status })) });
    if (path === "/v2/report") return ok({});
    if (path === "/activity/growth/buddy/agreement") { assert.equal(buddy, false); return ok({}); }
    if (path === "/activity/growth/buddy/first") { assert.equal(p.seen.some(r => r.path === "/activity/growth/buddy/agreement"), true); buddy = true; return ok({ credit: 300 }); }
    if (path.endsWith("/accept")) { assert.equal(buddy, true); return ok({ results: [{ task_code: "create_canvas", status: "accepted" }] }); }
    if (path.endsWith("/create_canvas/claim")) return ok({ credit: 100 });
    if (path.endsWith("/first_buddy/claim")) return ok({ credit: 300 });
    if (path === "/v2/chat/completions") return sse();
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  assert.equal(buddy, true);
  assert.equal(p.seen.filter(r => r.path.endsWith("/first_buddy/claim")).length, 1);
  assert.equal(p.seen.find(r => r.path === "/v2/report").body[0].userId, "u1");
});

test("a partially failed report resumes remaining events without repeating accepted ones", async t => {
  let sent = 0, attempts = 0;
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "template_5", accept_status: sent === 3 ? "completed" : "accepted", task_type: "single", progress: { current: sent, target: 3 } }] });
    if (path === "/v2/report") { if (++attempts === 2) throw new Error("network interrupted"); sent++; return ok({}); }
    if (path.endsWith("/claim")) return ok({ credit: 200 });
    throw new Error(path);
  });
  await assert.rejects(p.run("tasks"), /network interrupted/);
  await p.run("tasks");
  assert.equal(sent, 3);
  assert.equal(attempts, 4);
  assert.equal(p.seen.filter(r => r.path.endsWith("/template_5/claim")).length, 1);
});

test("completed desktop-only tasks can be claimed, unfinished ones show their required action", async t => {
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [
      { task_code: "Library_read", accept_status: "completed", progress: { current: 1, target: 1 } },
      { task_code: "wb_wechat_oa_subscribe_task", accept_status: "accepted", progress: { current: 0, target: 1 } }
    ] });
    if (path === "/v2/report") return ok({});
    return ok({ credit: 100 });
  });
  await p.run("tasks");
  assert.ok(p.seen.some(r => r.path.endsWith("/Library_read/claim")));
  assert.ok(!p.seen.some(r => r.path.endsWith("/wb_wechat_oa_subscribe_task/claim")));
  assert.ok(p.logs.some(s => s.includes("需要关注官方公众号")));
  // The job row shows the last line: it must not read as if everything was done.
  assert.equal(p.logs.at(-1), "本次领奖 1 项；1 项需要你手动完成：wb_wechat_oa_subscribe_task");
});

test("idle travel with buddy_id=0 departs using the server's destination ID", async t => {
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/status")) return ok({ state: "idle", buddy_id: 0, daily_limit_reached: false });
    if (path.endsWith("/config")) return ok({ locations: [{ id: 42, name: "杭州" }] });
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "first_buddy", accept_status: "claimed" }] });
    if (path.endsWith("/depart")) { assert.deepEqual(request.body, { location_id: 42 }); return ok({}); }
    throw new Error("unexpected " + path);
  });
  await p.run("travel");
  assert.ok(p.logs.includes("猫猫已出发：杭州"));
});

test("a rejected travel claim is not logged as earned credit", async t => {
  const p = fixture(t, path => path.endsWith("/status") ? ok({ state: "arrived" }) : Response.json({ code: 400, msg: "not arrived" }));
  await assert.rejects(p.run("travel"));
  assert.ok(!p.logs.some(s => s.includes("已领取")));
});

test("an arrived travel claim retries with record_id when the server asks for it", async t => {
  let claimed = false;
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/travel/status")) return ok(claimed ? { state: "traveling" } : { state: "arrived", record_id: 77 });
    if (path.endsWith("/travel/claim")) {
      if (request?.body?.record_id === 77) { claimed = true; return ok({ reward_credit: 30 }); }
      return Response.json({ code: 400, msg: "record_id required" });
    }
    throw new Error("unexpected " + path);
  });
  await p.run("travel");
  assert.ok(p.logs.some(s => s.includes("已领取 30 积分")));
});

test("zero-day streak after an accepted report remains unconfirmed", async t => {
  const p = fixture(t, path => {
    if (path === "/v2/chat/completions") return sse();
    if (path === "/v2/report") return ok({});
    return ok(path.endsWith("/streak") ? { streak: { days: 0 } } : {});
  });
  await assert.rejects(p.run("activity"), /尚未确认/);
  assert.deepEqual(p.state.daily, {});
});

test("enterprise accounts never hit personal reward endpoints", async t => {
  const p = fixture(t, () => { throw new Error("should not fetch"); });
  p.context.account.enterprise = true;
  assert.equal((await p.run("all")).reason, "enterprise");
  assert.equal(p.seen.length, 0);
});

test("night tasks report at most once per account/day even when their target spans several days", async t => {
  let sent = 0;
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "black_cat", task_type: "single", accept_status: "accepted", progress: { current: sent, target: 3 } }] });
    if (path === "/v2/report") { sent++; return ok({}); }
    throw new Error("unexpected " + path);
  });
  // Put this fixture at hour 02 without changing the machine's clock.
  const offset = (2 - new Date().getUTCHours() + 36) % 24 - 12;
  p.context.config.timezone = `Etc/GMT${offset >= 0 ? "-" : "+"}${Math.abs(offset)}`;
  await p.run("night"); await p.run("night");
  assert.equal(sent, 1);
  assert.ok(!p.seen.some(r => r.path.endsWith("/claim")));
});

test("the day boundary uses the selected timezone", () => {
  assert.equal(calendar(new Date("2026-10-28T16:01:00Z"), "Asia/Shanghai").day, "2026-10-29");
  assert.equal(calendar(new Date("2026-10-28T16:01:00Z"), "UTC").day, "2026-10-28");
});

// ---- expert experience (fixed ids) --------------------------------------
test("a fixed-expert task chats with the bound expert and reports the LOCAL use chain", async t => {
  let done = false;
  const task = { task_code: "WorkBuddy_Valorant", accept_status: "accepted", task_type: "single", progress: { current: 0, target: 1 } };
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ ...task, progress: { current: done ? 1 : 0, target: 1 } }] });
    if (path === "/v2/report") { done = true; return ok({}); }
    if (path === "/v2/chat/completions") return sse();
    if (path === "/portal/operation-platform/market/expert/list") return ok({ experts: [] });
    if (path.endsWith("/WorkBuddy_Valorant/claim")) return ok({ credit: 100 });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  const chat = p.seen.find(r => r.path === "/v2/chat/completions");
  assert.equal(chat.headers["X-Expert-Id"], "ex_xQHHD1u5Jkua");
  const body = p.seen.find(r => r.path === "/v2/report").body;
  const codes = body.map(e => e.eventCode);
  for (const code of ["expert_summon_click", "expert_summoned", "expert_actual_use"]) assert.ok(codes.includes(code), code);
  const use = body.find(e => e.eventCode === "expert_actual_use");
  assert.equal(use.mode, "LOCAL");
  assert.equal(use.type, "");
  assert.equal(use.cost, 0);
  assert.equal(use.id, "ex_xQHHD1u5Jkua");
  assert.equal(use.expertTitle, "无畏契约拼豆专家");
  assert.equal(use.requestId, SSE_ID);
  assert.ok(p.seen.some(r => r.path.endsWith("/WorkBuddy_Valorant/claim")));
});

test("a market-expert task uses the market list and one real chat per expert", async t => {
  let round = 0;
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "expert_5", accept_status: "accepted", task_type: "single", progress: { current: round, target: 1 } }] });
    if (path === "/v2/report") { round++; return ok({}); }
    if (path === "/v2/chat/completions") return sse();
    if (path === "/portal/operation-platform/market/expert/list") return ok({ experts: [{ expert_id: "ex_AAA", display_name_zh: "专家甲", profession_zh: "职业甲", expert_type: "agent", version: "2.0.0" }] });
    if (path.endsWith("/expert_5/claim")) return ok({ credit: 50 });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  const market = p.seen.filter(r => r.path === "/portal/operation-platform/market/expert/list");
  assert.ok(market.length >= 1);
  assert.equal(market[0].body.expert_type, "agent");
  const chat = p.seen.find(r => r.path === "/v2/chat/completions");
  assert.equal(chat.headers["X-Expert-Id"], "ex_AAA");
  const reportBody = p.seen.find(r => r.path === "/v2/report").body;
  const use = reportBody.find(e => e.eventCode === "expert_actual_use");
  assert.equal(use.mode, "craft");
  // Market experts use a plain chat chain: has_expert stays false.
  assert.equal(reportBody.find(e => e.eventCode === "agent_task_created").has_expert, false);
});

// ---- mini-program family -------------------------------------------------
test("mini-program tasks are accepted with the miniprogram header and report mp events", async t => {
  let sent = 0, accepted = false;
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/tasks")) {
      const mp = request.headers["X-Client-Platform"] === "miniprogram";
      return ok({ tasks: mp ? [{ task_code: "Sequential_Tasks_1", accept_status: accepted ? "accepted" : "not_accepted", task_type: "single", progress: { current: sent, target: 1 } }] : [] });
    }
    if (path.endsWith("/accept")) { accepted = true; return ok({ results: [{ task_code: "Sequential_Tasks_1", status: "accepted" }] }); }
    if (path === "/v2/report") { sent++; return ok({}); }
    if (path.endsWith("/Sequential_Tasks_1/claim")) return ok({ credit: 100 });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  const mpAccept = p.seen.find(r => r.path.endsWith("/accept") && r.headers["X-Client-Platform"] === "miniprogram");
  assert.ok(mpAccept, "accept must carry X-Client-Platform: miniprogram");
  assert.deepEqual(mpAccept.body, { task_codes: ["Sequential_Tasks_1"] });
  const report = p.seen.find(r => r.path === "/v2/report");
  assert.ok(report, "an mp chat event is reported");
  assert.equal(report.headers["X-Client-Platform"], "mp-weixin");
  assert.equal(report.body[0].ideType, "WorkBuddy_MP");
  assert.equal(report.body[0].agentName, "mp");
});

test("a mini-program chat target of 5 is filled with one event per unit", async t => {
  let sent = 0;
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/tasks")) {
      const mp = request.headers["X-Client-Platform"] === "miniprogram";
      return ok({ tasks: mp ? [{ task_code: "Sequential_Tasks_3", accept_status: "accepted", progress: { current: sent, target: 5 } }] : [] });
    }
    if (path === "/v2/report") { sent++; return ok({}); }
    if (path.endsWith("/Sequential_Tasks_3/claim")) return ok({ credit: 300 });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  assert.equal(sent, 5);
  assert.ok(p.seen.some(r => r.path.endsWith("/Sequential_Tasks_3/claim")));
});

test("an mp claim that answers task not found is retried with the web header", async t => {
  const task = { task_code: "Sequential_Tasks_1", accept_status: "completed", progress: { current: 1, target: 1 } };
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/tasks")) return ok({ tasks: request.headers["X-Client-Platform"] === "miniprogram" ? [task] : [] });
    if (path.endsWith("/Sequential_Tasks_1/claim")) {
      if (request.headers["X-Client-Platform"] === "miniprogram") return Response.json({ code: 400, msg: "task not found" });
      return ok({ credit: 100 });
    }
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  const claims = p.seen.filter(r => r.path.endsWith("/Sequential_Tasks_1/claim"));
  assert.equal(claims.length, 2);
  assert.equal(claims[0].headers["X-Client-Platform"], "miniprogram");
  assert.equal(claims[1].headers["X-Client-Platform"], "web");
});

test("locked mini-program tasks are left for their unlock day", async t => {
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/tasks")) return ok({ tasks: request.headers["X-Client-Platform"] === "miniprogram"
      ? [{ task_code: "Sequential_Tasks_4", accept_status: "not_accepted", locked: true, progress: { current: 0, target: 1 } }] : [] });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  assert.ok(!p.seen.some(r => r.path.endsWith("/accept")));
  assert.ok(p.logs.some(s => s.includes("尚未解锁")));
});

test("the sweep claims completed tasks this build does not know yet", async t => {
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "brand_new_task_2030", accept_status: "completed", progress: { current: 1, target: 1 } }] });
    if (path.endsWith("/brand_new_task_2030/claim")) return ok({ credit: 88 });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  assert.ok(p.seen.some(r => r.path.endsWith("/brand_new_task_2030/claim")));
});

// ---- streak chain --------------------------------------------------------
test("bonus makes up every broken day this month, redeems unlocked tiers and caps lottery draws", async t => {
  let streaks = 0;
  const p = fixture(t, path => {
    if (path === "/activity/growth/heatmap") return ok({
      today: { date: "2026-11-05" },
      cells: [{ date: "2026-11-03", score: 0 }, { date: "2026-11-01", score: 0 }, { date: "2026-10-30", score: 0 }, { date: "2026-11-04", score: 9 }]
    });
    if (path === "/activity/growth/streak") return ok({
      streak: { days: ++streaks > 1 ? 9 : 5 }, makeup_cards: { balance: 2 },
      redemption_status: { tier_7d_status: "claimable", tier_14d_status: "locked", tier_28d_status: "claimed",
        tiers: [{ tier: "7d", credit: 100, chances: 0 }, { tier: "14d", credit: 200 }, { tier: "28d", credit: 300 }] }
    });
    if (path === "/activity/growth/makeup-cards/use") return ok({});
    if (path === "/activity/growth/redeem") return ok({});
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 25 });
    if (path === "/activity/growth/lottery/draw") return ok({ prize: "credit" });
    if (["/billing/meter/check-gift-claimed", "/billing/meter/compensation-status"].includes(path)) return ok({ active: false, claimed: false });
    throw new Error("unexpected " + path);
  });
  await p.run("bonus");
  const makeup = p.seen.filter(r => r.path === "/activity/growth/makeup-cards/use");
  assert.deepEqual(makeup.map(r => r.body.target_date), ["2026-11-03", "2026-11-01"]);
  const redeem = p.seen.filter(r => r.path === "/activity/growth/redeem");
  assert.deepEqual(redeem.map(r => r.body.tier), ["7d"]);
  assert.equal(p.seen.filter(r => r.path === "/activity/growth/lottery/draw").length, 20);
});

test("gift and compensation check status first and skip claiming when nothing is pending", async t => {
  const p = fixture(t, path => {
    if (path === "/activity/growth/heatmap") return ok({ cells: [] });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 }, redemption_status: { tiers: [] } });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 0 });
    if (path === "/billing/meter/check-gift-claimed") return ok({ active: true, claimed: true, credit_num: 1500 });
    if (path === "/billing/meter/compensation-status") return ok({ active: false, claimed: false, creditNum: 0 });
    throw new Error("unexpected " + path);
  });
  await p.run("bonus");
  assert.ok(!p.seen.some(r => r.path.endsWith("/claim-gift")));
  assert.ok(!p.seen.some(r => r.path.endsWith("/claim-compensation")));
  assert.ok(p.logs.some(s => s.includes("新手礼包：无可领取额度")));
});

test("a pending gift is claimed after its status check", async t => {
  let claimed = false;
  const p = fixture(t, path => {
    if (path === "/activity/growth/heatmap") return ok({ cells: [] });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 }, redemption_status: { tiers: [] } });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 0 });
    if (path === "/billing/meter/check-gift-claimed") return ok({ active: true, claimed, credit_num: 1500 });
    if (path === "/billing/meter/claim-gift") { claimed = true; return ok({ credit: 1500 }); }
    if (path === "/billing/meter/compensation-status") return ok({ active: false });
    throw new Error("unexpected " + path);
  });
  await p.run("bonus");
  assert.ok(p.seen.some(r => r.path.endsWith("/claim-gift")));
  assert.ok(p.logs.some(s => s.includes("新手礼包：已领取 1500 积分")));
});

// ---- pacing and family-specific criteria --------------------------------
test("production pacing defaults are the measured ones (tests inject 0 only)", () => {
  // Compressed timers are injected by the fixture; a refactor that shrinks
  // these defaults would let bursts through and get them rolled back.
  assert.equal(MP_CHAT_GAP_MS, 45_000);
  assert.equal(MP_CHAT_JITTER_MS, 10_000);
  assert.equal(MP_POLL_MS, 3_000);
  assert.equal(SETTLE_MS, 4_000);
  assert.equal(LOTTERY_CAP, 20);
});

test("Sequential_Tasks_2 chats through the market expert and reports the mp expert use", async t => {
  let sent = false;
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/tasks")) {
      const mp = request.headers["X-Client-Platform"] === "miniprogram";
      return ok({ tasks: mp ? [{ task_code: "Sequential_Tasks_2", accept_status: sent ? "completed" : "accepted", progress: { current: sent ? 1 : 0, target: 1 } }] : [] });
    }
    if (path === "/v2/report") { sent = true; return ok({}); }
    if (path === "/portal/operation-platform/market/expert/list") return ok({ experts: [{ expert_id: "ex_MP1", display_name_zh: "小程序专家", expert_type: "agent" }] });
    if (path.endsWith("/Sequential_Tasks_2/claim")) return ok({ credit: 200 });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  const report = p.seen.find(r => r.path === "/v2/report");
  assert.equal(report.body[0].eventCode, "expert_actual_use");
  assert.equal(report.body[0].source, "mini_program");
  assert.equal(report.body[0].id, "ex_MP1");
  assert.equal(report.body[0].name, "ex_MP1");
  assert.equal(report.body[0].expertTitle, "小程序专家");
  assert.equal(report.body[0].type, "send_message");
  assert.ok(p.seen.some(r => r.path.endsWith("/Sequential_Tasks_2/claim")));
});

test("Sequential_Tasks_5 reports the mp model event and falls back to the PC single event", async t => {
  let models = 0;
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/tasks")) {
      const mp = request.headers["X-Client-Platform"] === "miniprogram";
      return ok({ tasks: mp ? [{ task_code: "Sequential_Tasks_5", accept_status: "accepted", progress: { current: 0, target: 1 } }] : [] });
    }
    if (path === "/v2/report") {
      const first = request.body[0];
      if (first.requestModelId === "glm-5.2") models++;
      return ok({});
    }
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  // Primary (mp) then fallback (PC) — both carry the model id/name pair.
  assert.equal(models, 2);
  assert.ok(p.logs.some(s => s.includes("判据待解锁后校正")));
});

test("a pending compensation is claimed after its status check", async t => {
  let claimed = false;
  const p = fixture(t, path => {
    if (path === "/activity/growth/heatmap") return ok({ cells: [] });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 }, redemption_status: { tiers: [] } });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 0 });
    if (path === "/billing/meter/check-gift-claimed") return ok({ active: false, claimed: false });
    if (path === "/billing/meter/compensation-status") return ok({ active: true, claimed, creditNum: 200 });
    if (path === "/billing/meter/claim-compensation") { claimed = true; return ok({ credit: 200 }); }
    throw new Error("unexpected " + path);
  });
  await p.run("bonus");
  assert.ok(p.seen.some(r => r.path.endsWith("/claim-compensation")));
  assert.ok(p.logs.some(s => s.includes("活动补偿：已领取 200 积分")));
});

test("a web task claim carries the explicit web platform header", async t => {
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "chat_5", accept_status: "completed", progress: { current: 1, target: 1 } }] });
    if (path.endsWith("/chat_5/claim")) return ok({ credit: 100 });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  const claim = p.seen.find(r => r.path.endsWith("/chat_5/claim"));
  assert.equal(claim.headers["X-Client-Platform"], "web");
});

test("black_cat reports the model id as both id and name", async t => {
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "black_cat", accept_status: "accepted", progress: { current: 0, target: 3 } }] });
    if (path === "/v2/report") return ok({});
    if (path === "/v2/chat/completions") return sse();
    throw new Error("unexpected " + path);
  });
  const offset = (2 - new Date().getUTCHours() + 36) % 24 - 12;
  p.context.config.timezone = `Etc/GMT${offset >= 0 ? "-" : "+"}${Math.abs(offset)}`;
  await p.run("night");
  const created = p.seen.find(r => r.path === "/v2/report").body.find(e => e.eventCode === "agent_task_created");
  assert.equal(created.requestModelId, "glm-5.2");
  assert.equal(created.requestModelName, "glm-5.2");
});

test("an already_claimed claim answer is not counted as a new claim", async t => {
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "chat_5", accept_status: "completed", progress: { current: 1, target: 1 } }] });
    if (path.endsWith("/chat_5/claim")) return ok({ already_claimed: true, credit: 0 });
    throw new Error("unexpected " + path);
  });
  await p.run("tasks");
  assert.ok(p.logs.some(s => s.includes("此前已领取（幂等）")));
  assert.ok(!p.logs.some(s => s.includes("已领奖")));
});

test("a disabled lottery module draws nothing even with chances left", async t => {
  const p = fixture(t, path => {
    if (path === "/activity/growth/heatmap") return ok({ cells: [] });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 }, redemption_status: { tiers: [] } });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 3, module: { enabled: false } });
    if (["/billing/meter/check-gift-claimed", "/billing/meter/compensation-status"].includes(path)) return ok({ active: false });
    throw new Error("unexpected " + path);
  });
  await p.run("bonus");
  assert.equal(p.seen.filter(r => r.path === "/activity/growth/lottery/draw").length, 0);
});

test("a gift status that omits claimed is treated as unclaimed", async t => {
  const p = fixture(t, path => {
    if (path === "/activity/growth/heatmap") return ok({ cells: [] });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 }, redemption_status: { tiers: [] } });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 0 });
    if (path === "/billing/meter/check-gift-claimed") return ok({ active: true, credit_num: 100 });
    if (path === "/billing/meter/claim-gift") return ok({ credit: 100 });
    if (path === "/billing/meter/compensation-status") return ok({ active: false });
    throw new Error("unexpected " + path);
  });
  await p.run("bonus");
  assert.ok(p.seen.some(r => r.path.endsWith("/claim-gift")));
});

test("travel falls back to the fixed destination when the config route is absent", async t => {
  const p = fixture(t, (path, request) => {
    if (path.endsWith("/travel/status")) return ok({ state: "idle", daily_limit_reached: false });
    if (path.endsWith("/travel/config")) return Response.json({ code: 404, msg: "not found" }, { status: 404 });
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "first_buddy", accept_status: "claimed" }] });
    if (path.endsWith("/travel/depart")) { assert.equal(request.body.location_id, 4); return ok({}); }
    throw new Error("unexpected " + path);
  });
  await p.run("travel");
  assert.ok(p.logs.some(s => s.includes("猫猫已出发")));
});

test("the night task never enters the real-chat retry path (one report per night)", async t => {
  let sent = 0;
  const p = fixture(t, path => {
    if (path.endsWith("/tasks")) return ok({ tasks: [{ task_code: "black_cat", task_type: "single", accept_status: "accepted", progress: { current: sent, target: 3 } }] });
    if (path === "/v2/report") { sent++; return ok({}); }
    if (path === "/v2/chat/completions") return sse();
    if (path.endsWith("/black_cat/claim")) return ok({ credit: 50 });
    throw new Error("unexpected " + path);
  });
  const offset = (2 - new Date().getUTCHours() + 36) % 24 - 12;
  p.context.config.timezone = `Etc/GMT${offset >= 0 ? "-" : "+"}${Math.abs(offset)}`;
  await p.run("night");
  assert.equal(sent, 1);
  assert.ok(!p.seen.some(r => r.path === "/v2/chat/completions"), "night task must not open a real chat");
  assert.ok(!p.seen.some(r => r.path.endsWith("/claim")));
});

test("a rate limit on a supplemental task list is not swallowed", async t => {
  const p = fixture(t, path => {
    if (path === "/v2/activity/growth/tasks") return ok({ tasks: [] });
    if (path === "/activity/growth/tasks") return Response.json({ code: 429, msg: "slow down" }, { status: 429 });
    throw new Error("unexpected " + path);
  });
  await assert.rejects(p.run("tasks"), e => e.limited === true);
});

test("a rate limit during redemption fails the round instead of being logged away", async t => {
  const p = fixture(t, path => {
    if (path === "/activity/growth/heatmap") return ok({ cells: [] });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 9 }, redemption_status: { tier_7d_status: "claimable", tiers: [{ tier: "7d", credit: 100 }] } });
    if (path === "/activity/growth/redeem") return Response.json({ code: 429, msg: "slow down" }, { status: 429 });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 0 });
    throw new Error("unexpected " + path);
  });
  await assert.rejects(p.run("bonus"), e => e.limited === true);
});

test("a closed gift activity is re-checked on later runs instead of settling forever", async t => {
  let active = false;
  const p = fixture(t, path => {
    if (path === "/activity/growth/heatmap") return ok({ cells: [] });
    if (path === "/activity/growth/streak") return ok({ streak: { days: 1 }, redemption_status: { tiers: [] } });
    if (path === "/activity/growth/lottery/summary") return ok({ chances: 0 });
    if (path === "/billing/meter/check-gift-claimed") return ok({ active, claimed: false, credit_num: 100 });
    if (path === "/billing/meter/claim-gift") return ok({ credit: 100 });
    if (path === "/billing/meter/compensation-status") return ok({ active: false });
    throw new Error("unexpected " + path);
  });
  await p.run("bonus");
  assert.ok(!p.seen.some(r => r.path.endsWith("/claim-gift")), "nothing pending while inactive");
  active = true;
  await p.run("bonus");
  assert.ok(p.seen.some(r => r.path.endsWith("/claim-gift")), "a later run must claim once the activity opens");
});

test("a level-family task without progress is manual, never a failed task", async t => {
  const p = fixture(t, path => {
    if (path === "/activity/growth/tasks") return ok({ tasks: [{ code: "expert_summoned", title: "召唤一次专家", status: "available" }] });
    if (path === "/v2/activity/growth/tasks") return ok({ tasks: [] });
    throw new Error("unexpected " + path);
  });
  const result = await p.run("tasks");
  assert.equal(result.checked, 1);
  assert.ok(p.logs.some(s => s.includes("召唤一次专家：等级任务")));
  assert.ok(!p.logs.some(s => s.includes("缺少有效进度信息")));
  assert.ok(!p.seen.some(r => r.path.endsWith("/accept")));
});
