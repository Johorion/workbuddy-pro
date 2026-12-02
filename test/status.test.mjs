import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, HEALTH_TEXT, MIN_PROBE_GAP_MS, PROBE_TTL_MS, healthOf, isUsable, probeAccount } from "../lib/status.mjs";
import { defaults } from "../lib/store.mjs";
import { WorkBuddyClient } from "../lib/client.mjs";

const account = { id: "cn:u1", realm: "cn", auth: { uid: "u1", access: "a", expires: Date.now() + 86400_000 } };
const clientFor = reply => new WorkBuddyClient(account, { ...defaults, accountLockDir: "/tmp" }, { gap: 0, fetcher: reply });

test("a 403 with code 11140 is a restriction, not a generic permission error", () => {
  const body = JSON.stringify({ code: 11140, msg: "request illegal", displayMsg: { en: "Your account has been restricted due to unusual activity", zh: "账号存在异常行为，已被限制使用" } });
  assert.deepEqual(classify(403, body), { health: "restricted", code: 11140, message: "账号存在异常行为，已被限制使用" });
  // the English words alone are enough (a vendor envelope may drop the code)
  assert.equal(classify(403, "Your account has been restricted due to unusual activity").health, "restricted");
  // 111400 is a different error and must not match
  assert.equal(classify(403, JSON.stringify({ code: 111400 })).health, "forbidden");
});

test("401, 429, 402/14018 and 5xx each get their own status", () => {
  assert.equal(classify(401, "").health, "expired");
  assert.equal(classify(429, "").health, "limited");
  assert.equal(classify(402, "").health, "exhausted");
  assert.equal(classify(400, JSON.stringify({ code: 14018 })).health, "exhausted");
  assert.equal(classify(503, "").health, "upstream");
  assert.equal(classify(400, "{}").health, "failed");
});

test("a probe reads a 2xx stream as usable without parsing its SSE body", async () => {
  let cancelled = false;
  const got = await probeAccount(clientFor(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(": heartbeat\n")); } , cancel() { cancelled = true; } }), { status: 200 })));
  assert.equal(got.health, "ok");
  assert.ok(Number.isFinite(got.at));
});

test("a probe reports the vendor's restriction from a real 403 body", async () => {
  const body = JSON.stringify({ code: 11140, msg: "request illegal", displayMsg: { zh: "账号存在异常行为，已被限制使用" } });
  const got = await probeAccount(clientFor(async () => Response.json(JSON.parse(body), { status: 403 })));
  assert.equal(got.health, "restricted");
  assert.equal(got.code, 11140);
});

test("a network failure is not a verdict on the account", async () => {
  const got = await probeAccount(clientFor(async () => { throw Object.assign(new Error("socket"), { cause: { code: "ECONNRESET" } }); }));
  assert.equal(got.health, "unreachable");
});

test("health labels cover every status and unknown rows stay usable", () => {
  for (const key of ["ok", "restricted", "expired", "exhausted", "limited", "forbidden", "upstream", "unreachable", "failed", "unknown"]) {
    assert.ok(HEALTH_TEXT[key], key);
    assert.equal(typeof HEALTH_TEXT[key].label, "string");
  }
  assert.equal(healthOf({}), "unknown");
  assert.equal(isUsable({}), true, "an account never probed is not called broken");
  assert.equal(isUsable({ status: { health: "ok" } }), true);
  assert.equal(isUsable({ status: { health: "restricted" } }), false);
  assert.ok(PROBE_TTL_MS >= 60_000);
});

test("the probe's request is a real completion: right model per build, streamed, one token", async () => {
  const seen = [];
  const fetcher = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(": heartbeat\n")); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const cn = new WorkBuddyClient({ id: "cn:u1", realm: "cn", auth: { uid: "u1", access: "a", expires: Date.now() + 86400_000 } }, { ...defaults, accountLockDir: "/tmp" }, { gap: 0, fetcher });
  await probeAccount(cn);
  const ai = new WorkBuddyClient({ id: "ai:u1", realm: "ai", auth: { uid: "u1", access: "a", expires: Date.now() + 86400_000 } }, { ...defaults, accountLockDir: "/tmp" }, { gap: 0, fetcher });
  await probeAccount(ai);
  assert.equal(seen[0].body.model, "deepseek-v4.1-flash");
  assert.equal(seen[1].body.model, "default-model");
  for (const call of seen) {
    assert.equal(call.body.stream, true);
    assert.equal(call.body.max_tokens, 1);
    assert.match(call.url, /\/v2\/chat\/completions$/);
    assert.ok(call.headers["X-Conversation-ID"], "conversation id");
    assert.ok(call.headers["X-Conversation-Request-ID"], "turn id");
    assert.ok(call.headers["X-Conversation-Message-ID"], "message id");
    assert.match(call.headers.Authorization, /^Bearer /);
  }
  // each build talks to its own host
  assert.match(seen[0].url, /workbuddy\.cn/);
  assert.match(seen[1].url, /workbuddy\.ai/);
});

test("a 200 HTML login page or a 200 error envelope is not 'usable'", async () => {
  const html = await probeAccount(clientFor(async () => new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html" } })));
  assert.equal(html.health, "unknown");
  const inband = await probeAccount(clientFor(async () => new Response('data: {"code":11140,"msg":"request illegal"}\n', { status: 200, headers: { "content-type": "text/event-stream" } })));
  assert.equal(inband.health, "restricted");
  const exhausted = await probeAccount(clientFor(async () => new Response('data: {"code":14018}\n', { status: 200, headers: { "content-type": "text/event-stream" } })));
  assert.equal(exhausted.health, "exhausted");
});

test("11128 is a request-shape refusal and never marks the account", async () => {
  const got = await probeAccount(clientFor(async () => Response.json({ code: 11128, msg: "request illegal" }, { status: 400 })));
  assert.equal(got.health, "unknown");
});

// The gateway's 401 is a plain HTML page: a dead sign-in and a request blocked
// by risk control look identical, so the status alone must not decide. Only a
// renewal is authority — a restricted account's refresh still succeeds.
test("a 401 is only 'expired' when the renewal itself is refused", async () => {
  // Each case gets its own refresh token: renewals are cached per token, so a
  // shared one would let the first case answer the second.
  const withRefresh = (refresh, expires, refreshReply) => {
    const a = { id: "magpie:workbuddy#u9", realm: "cn", name: "f", source: "magpie", file: "/tmp/none.json", key: "workbuddy#u9", auth: { uid: "u9", access: "tok", refresh, expires } };
    return new WorkBuddyClient(a, { ...defaults, accountLockDir: "/tmp" }, { gap: 0, fetcher: async url => {
      if (new URL(url).pathname === "/v2/plugin/auth/token/refresh") return refreshReply();
      return new Response("<html>401 Authorization Required</html>", { status: 401, headers: { "content-type": "text/html" } });
    } });
  };
  // a live session whose request was blocked: the renewal succeeds
  const blocked = await probeAccount(withRefresh("rt-live", Date.now() + 1000, () => Response.json({ code: 0, data: { accessToken: "new", refreshToken: "r2", expiresIn: 86400 } })));
  assert.equal(blocked.health, "forbidden", "a live session is not painted as expired");
  // a sign-in the vendor really ended: the renewal is refused
  const dead = await probeAccount(withRefresh("rt-dead", Date.now() + 1000, () => Response.json({ code: 12153, msg: "Invalid refresh token" }, { status: 400 })));
  assert.equal(dead.health, "expired");
  // a renewal that could not answer at all proves nothing either way
  const unknown = await probeAccount(withRefresh("rt-net", Date.now() + 1000, () => { throw new Error("ECONNRESET"); }));
  assert.ok(["unknown", "unreachable"].includes(unknown.health), `got ${unknown.health}`);
});

test("a sign-in due for renewal is renewed before the probe", async () => {
  let renewed = 0, chat = 0;
  const fetcher = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/v2/plugin/auth/token/refresh") { renewed++; return Response.json({ code: 0, data: { accessToken: "new", refreshToken: "r2", expiresIn: 86400 } }); }
    if (path === "/v2/chat/completions") { chat++; return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } }); }
    throw new Error("unexpected " + path);
  };
  const account = { id: "magpie:workbuddy#u1", realm: "cn", name: "f", source: "magpie", file: "/tmp/none.json", key: "workbuddy#u1", auth: { uid: "u1", access: "old", refresh: "r", expires: Date.now() - 1000 } };
  const client = new WorkBuddyClient(account, { ...defaults, accountLockDir: "/tmp" }, { gap: 0, fetcher });
  const got = await probeAccount(client);
  assert.equal(got.health, "ok");
  assert.equal(renewed, 1);
  assert.equal(chat, 1, "the chat goes out with the renewed token");
});

test("the same verdict is not probed again within the floor, even when forced", async () => {
  const { __probesForTest, __probeCachedForTest } = await import("../lib/board.mjs");
  let calls = 0;
  const fetcher = async () => { calls++; return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } }); };
  const account = { id: "cn:floor", realm: "cn", auth: { uid: "u1", access: "tok", expires: Date.now() + 86400_000 } };
  const client = new WorkBuddyClient(account, { ...defaults, accountLockDir: "/tmp" }, { gap: 0, fetcher });
  await __probeCachedForTest(account, client);
  await __probeCachedForTest(account, client, true);
  assert.equal(calls, 1, "a forced refresh within the floor reuses the verdict");
  __probesForTest.delete(account.id);
});

test("a burst of refresh clicks cannot turn into a burst of probe chats", async () => {
  // The board floor (5 s) keeps a click loop from re-reading every account, and
  // the per-account floor (MIN_PROBE_GAP_MS) keeps even a forced refresh from
  // spending more than one chat inside it.
  //
  // A probe is a real chat, and the vendor answers chat with 11140 for exactly
  // the accounts that get probed too often. The reference gateways on the same
  // accounts avoid timed chat probes altogether, so the floor here is a
  // quarter of an hour, not seconds.
  assert.ok(MIN_PROBE_GAP_MS >= 10 * 60_000, "the probe floor is ten minutes");
  assert.ok(PROBE_TTL_MS >= 60 * 60_000, "a proven verdict is trusted for an hour, not half");
  const { __probeCachedForTest, __probesForTest } = await import("../lib/board.mjs");
  let chats = 0;
  const fetcher = async () => { chats++; return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } }); };
  const account = { id: "cn:burst", realm: "cn", auth: { uid: "u1", access: "tok", expires: Date.now() + 86400_000 } };
  const client = new WorkBuddyClient(account, { ...defaults, accountLockDir: "/tmp" }, { gap: 0, fetcher });
  for (let i = 0; i < 20; i++) await __probeCachedForTest(account, client, true);
  assert.equal(chats, 1, "twenty forced refreshes still spend one chat");
  __probesForTest.delete(account.id);
});

// The row's "刷状态" reports in the shape the reference harness uses for its
// probe notice: the verdict first, the reason after it, on one line.
test("a refresh answers with one line: passed, or failed and why", async () => {
  const { probeNotice } = await import("../lib/status.mjs");
  assert.deepEqual(probeNotice({ status: { health: "ok", model: "deepseek-v4.1-flash" } }),
    { tone: "ok", text: "测试通过：deepseek-v4.1-flash 正常返回" });
  assert.deepEqual(probeNotice({ status: { health: "restricted", model: "default-model", message: "账号存在异常行为，已被限制使用" } }),
    { tone: "warn", text: "测试未通过：default-model — 账号存在异常行为，已被限制使用" });
  // a soft verdict is still reported, not swallowed
  assert.equal(probeNotice({ status: { health: "limited", model: "m", message: "上游限流，稍后自动重试" } }).tone, "warn");
  // a row with no verdict yet says so rather than claiming a pass
  assert.equal(probeNotice({}).tone, "");
  // the notice names the model that was actually sent
  const seen = await probeAccount(clientFor(async () => new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } })));
  assert.equal(seen.model, "deepseek-v4.1-flash");
});
