// The protocol sign-in (phone + SMS code) against a mock of the signin service:
// session creation, code send with cooldown/captcha, verify, finalize and the
// account lookup. No real SMS is involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "wb-pro-login-"));
process.env.WORKBUDDY_PRO_DIR = dir;
process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "own.json");

const state = { sms: "ok", verify: "ready_to_login", finalized: false, accountUid: "u-1" };
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  let body = "";
  req.on("data", c => body += c);
  req.on("end", () => {
    if (url.pathname.endsWith("/signin/phone/login")) return send(200, { session_state: "ss-1", request_id: "r1" });
    if (url.pathname.endsWith("/signin/phone/sms")) return send(200, { status: state.sms });
    if (url.pathname.endsWith("/signin/phone/verify")) {
      const got = JSON.parse(body || "{}");
      if (got.sms_code !== "123456") return send(200, { status: "failed", error: "验证码错误" });
      return send(200, { status: state.verify, ticket: "t-1" });
    }
    if (url.pathname.endsWith("/signin/finalize")) {
      state.finalized = true;
      return send(200, { code: 0, data: { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, domain: "www.codebuddy.cn" } });
    }
    if (url.pathname.endsWith("/v2/plugin/login/account")) return send(200, { data: { uid: state.accountUid, nickname: "甲" } });
    send(404, { error: "no route" });
  });
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
process.env.WORKBUDDY_PRO_LOGIN_BASE = `http://127.0.0.1:${server.address().port}`;
const login = await import("../lib/login.mjs");

test.after(() => new Promise(resolve => server.close(resolve)));

test("start：建会话、发码、落盘待完成会话", async t => {
  t.after(() => rmSync(join(dir, "login-pending.json"), { force: true }));
  state.sms = "ok";
  const got = await login.startPhoneLogin({ phone: "15900000036" });
  assert.equal(got.sent, true);
  const pending = JSON.parse(readFileSync(join(dir, "login-pending.json"), "utf8"));
  assert.equal(pending.sessionState, "ss-1");
  assert.equal(pending.phone, "+86 15900000036");
  assert.ok(pending.sentAt > 0);
});

test("cooldown：会话保留、不更新 sentAt；冷却后可补发", async t => {
  t.after(() => rmSync(join(dir, "login-pending.json"), { force: true }));
  state.sms = "cooldown";
  await assert.rejects(() => login.startPhoneLogin({ phone: "15900000036" }), e => e.cooldown === true);
  const pending = login.readPending();
  assert.ok(pending?.sessionState, "会话仍在");
  assert.equal(pending.sentAt, 0, "没有假装发出");
  state.sms = "ok";
  const again = await login.sendPendingCode(pending);
  assert.equal(again.sent, true);
});

test("captcha：明确报滑块，而不是当成已发码", async t => {
  t.after(() => rmSync(join(dir, "login-pending.json"), { force: true }));
  state.sms = "captcha_required";
  await assert.rejects(() => login.startPhoneLogin({ phone: "15900000036" }), /滑块/);
});

test("complete：验证码 → finalize → 返回 token 与 uid，会话清空", async t => {
  t.after(() => rmSync(join(dir, "login-pending.json"), { force: true }));
  state.sms = "ok"; state.verify = "ready_to_login"; state.finalized = false; state.accountUid = "u-1";
  await login.startPhoneLogin({ phone: "15900000036" });
  const got = await login.completePhoneLogin({ code: "123456" });
  assert.equal(got.uid, "u-1");
  assert.equal(got.tokens.access, "new-access");
  assert.equal(got.tokens.refresh, "new-refresh");
  assert.ok(got.tokens.expires > Date.now());
  assert.equal(state.finalized, true);
  assert.equal(login.readPending(), null, "完成后不再留会话");
});

test("错码：报错且会话保留，可重试", async t => {
  t.after(() => rmSync(join(dir, "login-pending.json"), { force: true }));
  state.sms = "ok";
  await login.startPhoneLogin({ phone: "15900000036" });
  await assert.rejects(() => login.completePhoneLogin({ code: "000000" }), /验证码/);
  assert.ok(login.readPending()?.sessionState, "会话保留");
  const ok = await login.completePhoneLogin({ code: "123456" });
  assert.equal(ok.tokens.access, "new-access");
});

test("account_select_required：明确报告需要选号，不盲目写入", async t => {
  t.after(() => rmSync(join(dir, "login-pending.json"), { force: true }));
  state.sms = "ok"; state.verify = "account_select_required";
  await login.startPhoneLogin({ phone: "15900000036" });
  await assert.rejects(() => login.completePhoneLogin({ code: "123456" }), /多个账号/);
  state.verify = "ready_to_login";
});