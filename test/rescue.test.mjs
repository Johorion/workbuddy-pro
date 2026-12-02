// The rescue path: a refreshed sign-in is written into every store that must
// agree (Magpie's provider store, this plugin's own store, another tool's file
// when that is where the token came from). Fixtures are synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDshCredentials } from "../lib/accounts.mjs";
import { defaults, writeJSON } from "../lib/store.mjs";
import { importRows, readStore } from "../lib/own-accounts.mjs";
import { rescueOne, rescueAccounts, saveDshAuth, saveMagpieSlot } from "../lib/rescue.mjs";

const magpieAuth = over => ({
  type: "oauth", uid: "u-mag", accountId: "甲", access: "old-access-token-aaaaaaaa",
  refresh: "old-refresh-token-bbbbbbbb", expires: Date.now() + 60_000,
  refreshExpiresAt: Date.now() + 86400_000, tokenType: "Bearer", domain: "www.codebuddy.cn",
  ...over
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-rescue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "own.json");
  const magpieDir = join(dir, "magpie");
  writeJSON(join(magpieDir, "plugin-auth.json"), {
    workbuddy: magpieAuth({ uid: "u-mag" }),
    qoder: { type: "oauth", uid: "u-other", access: "a" }
  });
  const dshFile = join(dir, "credentials.yaml");
  writeFileSync(dshFile, [
    "refs:",
    `  BUDDY_ACCOUNT_AAAA: '${JSON.stringify({ user_id: "u-dsh", access_token: "dsh-old-access", refresh_token: "dsh-old-refresh", expires_at: Date.now() + 60_000, refresh_expires_at: Date.now() + 86400_000, token_type: "Bearer", domain: "www.codebuddy.cn", nickname: "乙" })}'`,
    `  ZCODE_ACCOUNT_BBBB: '${JSON.stringify({ user_id: "u-zcode", access_token: "z", refresh_token: "z2" })}'`,
    ""
  ].join("\n"));
  const calls = [];
  const okFetch = async (url, init) => {
    calls.push({ url, refresh: init?.headers?.["X-Refresh-Token"] });
    return Response.json({ code: 0, data: { accessToken: "new-access-token-cccccccc", refreshToken: "new-refresh-token-dddddddd", expiresIn: 86_400 } });
  };
  const revokedFetch = async () => Response.json({ code: 12153, msg: "refresh token failed:idsvc token: invalid_grant: refresh token revoked" }, { status: 401 });
  const config = { ...defaults, magpieDir };
  return { dir, magpieDir, dshFile, config, calls, okFetch, revokedFetch };
}

const accountOf = (source, over = {}) => ({
  id: `magpie:workbuddy#u-mag`, realm: "cn", name: "甲", source, file: "", key: "",
  readOnly: false, note: "",
  auth: { access: "old-access-token-aaaaaaaa", refresh: "old-refresh-token-bbbbbbbb", expires: Date.now() + 60_000, refreshExpiresAt: Date.now() + 86400_000, tokenType: "Bearer", uid: "u-mag", domain: "www.codebuddy.cn" },
  ...over
});

test("Magpie 副本救回：新令牌写回原键，同时镜像到自有库", async t => {
  const { dir, magpieDir, config, okFetch } = fixture(t);
  await importRows([{ realm: "cn", uid: "u-mag", name: "甲", access: "own-old-access", refresh: "own-old-refresh", expires: Date.now() + 1000, tokenType: "Bearer", domain: "www.codebuddy.cn" }]);
  const account = accountOf("magpie", { file: join(magpieDir, "plugin-auth.json"), key: "workbuddy", id: "magpie:workbuddy" });
  const got = await rescueOne(account, config, { fetcher: okFetch, includeDsh: false });
  assert.equal(got.ok, true);
  assert.equal(got.source, "magpie");
  const all = JSON.parse(readFileSync(join(magpieDir, "plugin-auth.json"), "utf8"));
  assert.equal(all.workbuddy.access, "new-access-token-cccccccc");
  assert.equal(all.workbuddy.refresh, "new-refresh-token-dddddddd");
  assert.equal(all.workbuddy.uid, "u-mag", "其余字段保留");
  assert.equal(all.qoder.access, "a", "无关供应商不动");
  const own = readStore().accounts.find(a => a.uid === "u-mag");
  assert.equal(own.access, "new-access-token-cccccccc", "自有副本镜像到同一登录");
  assert.equal(own.refresh, "new-refresh-token-dddddddd");
  assert.ok(existsSync(join(magpieDir, "plugin-auth.json.bak")), "写前留 .bak");
});

test("自有副本救回：Magpie 里没有该 uid 时创建 provider#uid 键", async t => {
  const { magpieDir, config, okFetch } = fixture(t);
  await importRows([{ realm: "cn", uid: "u-only-own", name: "丙", access: "own-a", refresh: "own-r", expires: Date.now() + 1000, tokenType: "Bearer", domain: "www.codebuddy.cn" }]);
  const account = accountOf("own", {
    id: "own:cn:u-only-own", name: "丙",
    auth: { access: "own-a", refresh: "own-r", expires: Date.now() + 1000, refreshExpiresAt: Date.now() + 86400_000, tokenType: "Bearer", uid: "u-only-own", domain: "www.codebuddy.cn" }
  });
  const got = await rescueOne(account, config, { fetcher: okFetch, includeDsh: false });
  assert.equal(got.ok, true);
  assert.equal(got.source, "own");
  const all = JSON.parse(readFileSync(join(magpieDir, "plugin-auth.json"), "utf8"));
  assert.equal(all["workbuddy#u-only-own"].access, "new-access-token-cccccccc");
  assert.equal(all["workbuddy#u-only-own"].accountId, "丙");
  assert.equal(readStore().accounts[0].refresh, "new-refresh-token-dddddddd");
});

test("dsh 副本救回：Magpie、自有库、dsh 文件三处一致，dsh 其它条目不动", async t => {
  const { magpieDir, dshFile, config, okFetch } = fixture(t);
  await importRows([{ realm: "cn", uid: "u-dsh", name: "乙", access: "own-a", refresh: "own-r", expires: Date.now() + 1000, tokenType: "Bearer", domain: "www.codebuddy.cn" }]);
  const account = accountOf("dsh", {
    id: "dsh:BUDDY_ACCOUNT_AAAA", name: "乙", file: dshFile, key: "BUDDY_ACCOUNT_AAAA",
    auth: { access: "dsh-old-access", refresh: "dsh-old-refresh", expires: Date.now() + 60_000, refreshExpiresAt: Date.now() + 86400_000, tokenType: "Bearer", uid: "u-dsh", domain: "www.codebuddy.cn" }
  });
  const got = await rescueOne(account, config, { fetcher: okFetch, includeDsh: false });
  assert.equal(got.ok, true);
  assert.equal(got.source, "dsh");
  const all = JSON.parse(readFileSync(join(magpieDir, "plugin-auth.json"), "utf8"));
  assert.equal(all["workbuddy#u-dsh"].refresh, "new-refresh-token-dddddddd", "Magpie 侧写回");
  assert.equal(readStore().accounts[0].refresh, "new-refresh-token-dddddddd", "自有库镜像");
  const refs = parseDshCredentials(readFileSync(dshFile, "utf8"));
  const dsh = JSON.parse(refs.BUDDY_ACCOUNT_AAAA);
  assert.equal(dsh.refresh_token, "new-refresh-token-dddddddd", "dsh 自己的文件写回");
  assert.equal(dsh.access_token, "new-access-token-cccccccc");
  assert.equal(dsh.nickname, "乙", "dsh 条目其它字段保留");
  assert.equal(JSON.parse(refs.ZCODE_ACCOUNT_BBBB).user_id, "u-zcode", "别的条目不动");
  assert.ok(existsSync(dshFile + ".bak"), "dsh 写前留 .bak");
});

test("上游拒绝（12153 撤销）时不写任何库，错误如实带回", async t => {
  const { magpieDir, dshFile, config, revokedFetch } = fixture(t);
  await importRows([{ realm: "cn", uid: "u-mag", name: "甲", access: "own-a", refresh: "own-r", expires: Date.now() + 1000, tokenType: "Bearer", domain: "www.codebuddy.cn" }]);
  const before = readFileSync(join(magpieDir, "plugin-auth.json"), "utf8");
  const dshBefore = readFileSync(dshFile, "utf8");
  const account = accountOf("magpie", { file: join(magpieDir, "plugin-auth.json"), key: "workbuddy", id: "magpie:workbuddy" });
  const got = await rescueOne(account, config, { fetcher: revokedFetch, includeDsh: false });
  assert.equal(got.ok, false);
  assert.match(got.tried.join("\n"), /12153|revoked/);
  assert.equal(readFileSync(join(magpieDir, "plugin-auth.json"), "utf8"), before, "Magpie 文件一字不动");
  assert.equal(readFileSync(dshFile, "utf8"), dshBefore);
  assert.equal(readStore().accounts[0].refresh, "own-r");
});

test("副本顺序：主副本被撤销时换下一个副本继续救", async t => {
  const { magpieDir, config } = fixture(t);
  await importRows([{ realm: "cn", uid: "u-mag", name: "甲", access: "own-a", refresh: "own-live", expires: Date.now() + 1000, tokenType: "Bearer", domain: "www.codebuddy.cn" }]);
  const first = accountOf("magpie", { file: join(magpieDir, "plugin-auth.json"), key: "workbuddy", id: "magpie:workbuddy" });
  const alternate = accountOf("own", { id: "own:cn:u-mag", auth: { ...first.auth, access: "own-a", refresh: "own-live" } });
  const fetcher = async (url, init) => init.headers["X-Refresh-Token"] === "own-live"
    ? Response.json({ code: 0, data: { accessToken: "new-access-token-eeeeeeee", refreshToken: "new-refresh-token-ffffffff", expiresIn: 86_400 } })
    : Response.json({ code: 12153, msg: "refresh token revoked" }, { status: 401 });
  const got = await rescueOne({ ...first, alternates: [alternate] }, { ...config, magpieDir }, { fetcher, includeDsh: false });
  assert.equal(got.ok, true);
  assert.equal(got.source, "own");
  assert.equal(got.tried.length, 1, "失败的那次在 tried 里");
  const all = JSON.parse(readFileSync(join(magpieDir, "plugin-auth.json"), "utf8"));
  assert.equal(all["workbuddy"].access, "new-access-token-eeeeeeee", "救回后写回 Magpie 原键");
});

test("rescueAccounts 跳过健康账号，只处理临近到期的", async t => {
  const { magpieDir, config, okFetch } = fixture(t);
  // healthy far-future account under the same family
  const all = JSON.parse(readFileSync(join(magpieDir, "plugin-auth.json"), "utf8"));
  all["workbuddy#u-fresh"] = magpieAuth({ uid: "u-fresh", expires: Date.now() + 300 * 86400_000, refreshExpiresAt: Date.now() + 300 * 86400_000 });
  writeJSON(join(magpieDir, "plugin-auth.json"), all);
  await importRows([{ realm: "cn", uid: "u-mag", name: "甲", access: "own-a", refresh: "own-r", expires: Date.now() + 1000, tokenType: "Bearer", domain: "www.codebuddy.cn" }]);
  const report = await rescueAccounts(config, { fetcher: okFetch, includeDsh: false, ids: ["magpie:workbuddy", "magpie:workbuddy#u-fresh"] });
  const fresh = report.find(r => r.id === "magpie:workbuddy#u-fresh");
  assert.equal(fresh.skipped, "healthy");
  const mag = report.find(r => r.id === "magpie:workbuddy");
  assert.equal(mag.ok, true);
});

test("saveDshAuth 换行折行的旧值也能替换，且只动目标条目", t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-dsh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "credentials.yaml");
  const wrapped = JSON.stringify({ user_id: "u-1", access_token: "a", refresh_token: "r", nickname: "乙" });
  writeFileSync(file, `refs:\n  BUDDY_ACCOUNT_X: '${wrapped.slice(0, 20)}'\n    '${wrapped.slice(20)}'\n  OTHER: '{"user_id":"u-9"}'\n`);
  saveDshAuth(file, "BUDDY_ACCOUNT_X", { access: "na", refresh: "nr", expires: 123, refreshExpiresAt: 456 });
  const refs = parseDshCredentials(readFileSync(file, "utf8"));
  assert.equal(JSON.parse(refs.BUDDY_ACCOUNT_X).refresh_token, "nr");
  assert.equal(JSON.parse(refs.BUDDY_ACCOUNT_X).nickname, "乙");
  assert.equal(JSON.parse(refs.OTHER).user_id, "u-9");
});

test("pageRequest rescue：批量救援后重新载入看板", async t => {
  const { dir, magpieDir, okFetch } = fixture(t);
  const { initialize } = await import("../lib/store.mjs");
  initialize(dir);
  writeJSON(join(dir, "config.json"), { ...defaults, magpieDir, sources: { magpie: true, dsh: false, desktop: false } });
  await importRows([{ realm: "cn", uid: "u-mag", name: "甲", access: "own-a", refresh: "own-r", expires: Date.now() + 1000, tokenType: "Bearer", domain: "www.codebuddy.cn" }]);
  const { Runner } = await import("../lib/runner.mjs");
  const runner = new Runner(dir, { gap: 0, fetcher: okFetch, rescueDsh: false });
  const answer = await runner.pageRequest({ id: "rescue-1", at: Date.now(), action: "rescue" });
  assert.equal(answer.ok, true);
  assert.ok(answer.rescued >= 1, "至少救回一个");
  const all = JSON.parse(readFileSync(join(magpieDir, "plugin-auth.json"), "utf8"));
  assert.equal(all.workbuddy.access, "new-access-token-cccccccc");
});
