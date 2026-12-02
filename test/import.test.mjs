// The account import: an external tool's export (flat fields plus auth_raw and
// profile_raw) becomes rows in this plugin's own store, through a page channel
// that caps a request at 64 KB — hence batches. The fixtures are synthetic:
// a real export carries live credentials and never belongs in this repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, statSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, initialize, readJSON, writeJSON } from "../lib/store.mjs";
import { listAccounts } from "../lib/accounts.mjs";
import { Runner } from "../lib/runner.mjs";
import { WorkBuddyClient } from "../lib/client.mjs";
import {
  parseImportPayload, importRows, readStore, removeOwn, saveOwnAuth, ACCOUNTS_FILE
} from "../lib/own-accounts.mjs";

// A synthetic export entry in the shape the external tool writes. The CN
// domain is what that tool stamps on its China-build sign-ins.
const entry = over => ({
  uid: "u-imp-1",
  nickname: "导入账号甲",
  email: "imp-1@example.test",
  access_token: "imp-access-token-aaaabbbbccccdddd",
  refresh_token: "imp-refresh-token-aaaabbbbccccdddd",
  token_type: "Bearer",
  expires_at: Math.floor(Date.now() / 1000) + 86400,
  status: "normal",
  auth_raw: {
    accessToken: "imp-access-token-aaaabbbbccccdddd",
    refreshToken: "imp-refresh-token-aaaabbbbccccdddd",
    expiresIn: 2592000,
    refreshExpiresIn: 5183999,
    tokenType: "Bearer",
    domain: "www.codebuddy.cn"
  },
  profile_raw: { uid: "u-imp-1", nickname: "导入账号甲", phoneNumber: "10000000000" },
  created_at: Math.floor(Date.now() / 1000) - 3600,
  ...over
});

// A synthetic JWT: only the payload claims matter, and a fake one must never
// look like a real token beyond that.
const fakeJwt = claims => [
  Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
  Buffer.from(JSON.stringify(claims)).toString("base64url"),
  "sig"
].join(".");

test("外部导出的一个条目解析成国内版账号，令牌时间从秒转毫秒", () => {
  const { rows, problems } = parseImportPayload([entry()]);
  assert.equal(problems.length, 0);
  const row = rows[0];
  assert.equal(row.realm, "cn", "www.codebuddy.cn 是国内版");
  assert.equal(row.uid, "u-imp-1");
  assert.equal(row.name, "导入账号甲");
  assert.equal(row.access, "imp-access-token-aaaabbbbccccdddd");
  assert.equal(row.refresh, "imp-refresh-token-aaaabbbbccccdddd");
  assert.ok(row.expires > Date.now(), "expires_at 秒转毫秒后仍在未来");
  assert.ok(row.refreshExpiresAt > Date.now() + 30 * 86400_000, "refreshExpiresIn 计入");
  assert.equal(row.tokenType, "Bearer");
  assert.ok(row.addedAt <= Date.now(), "created_at 转成 addedAt");
});

test("缺 access、缺 uid、未知域名各自给出原因，其余照常导入", () => {
  const { rows, problems } = parseImportPayload([
    entry({ uid: "u-imp-2", nickname: "乙" }),
    entry({ uid: "u-imp-3", access_token: "", auth_raw: { ...entry().auth_raw, accessToken: "" } }),
    entry({ uid: "", nickname: "无 uid", profile_raw: { ...entry().profile_raw, uid: "" }, access_token: "imp-access-no-uid-hhhhiiii" }),
    entry({ uid: "u-imp-4", nickname: "异域", auth_raw: { ...entry().auth_raw, domain: "example.org" } }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].uid, "u-imp-2");
  assert.equal(problems.length, 3);
  assert.match(problems.join("\n"), /缺少 access_token/);
  assert.match(problems.join("\n"), /无法确定 uid/);
  assert.match(problems.join("\n"), /无法判断国内版\/国际版/);
});

test("国际版域名与令牌签发方都能判出版本；accepts {accounts:[…]} 与单对象", () => {
  const ai = parseImportPayload([entry({ uid: "u-ai-1", auth_raw: { ...entry().auth_raw, domain: "www.workbuddy.ai" } })]);
  assert.equal(ai.rows[0].realm, "ai");
  // no domain at all: the access token's issuer decides. The token is a
  // synthetic JWT whose payload names a China-build issuer.
  const noDomain = entry({
    uid: "u-imp-5",
    access_token: fakeJwt({ iss: "https://copilot.tencent.com/auth/realms/workbuddy", sub: "u-imp-5" })
  });
  delete noDomain.auth_raw.domain;
  const byIssuer = parseImportPayload([noDomain]);
  assert.equal(byIssuer.rows[0].realm, "cn", "iss 是 copilot.tencent.com 的令牌是国内版");
  const wrapped = parseImportPayload({ accounts: [entry({ uid: "u-imp-6" })] });
  assert.equal(wrapped.rows.length, 1);
  const single = parseImportPayload(entry({ uid: "u-imp-7" }));
  assert.equal(single.rows.length, 1);
  assert.throws(() => parseImportPayload("nope"), /accounts 列表/);
});

test("本插件自己写的行也能再导入：realm 与顶层 access/refresh 直接可用", () => {
  const stored = {
    realm: "ai", uid: "u-own-1", name: "自有导出", enterpriseId: "ent-1", domain: "www.workbuddy.ai",
    access: "own-access-token-1234567890", refresh: "own-refresh-token-1234567890",
    expires: Date.now() + 86400_000, refreshExpiresAt: Date.now() + 30 * 86400_000,
    tokenType: "Bearer", addedAt: Date.now() - 60_000
  };
  const { rows, problems } = parseImportPayload({ version: 1, accounts: [stored] });
  assert.equal(problems.length, 0);
  assert.equal(rows[0].realm, "ai", "顶层的 realm 优先于域名推断");
  assert.equal(rows[0].name, "自有导出");
  assert.equal(rows[0].access, stored.access);
  assert.equal(rows[0].refresh, stored.refresh);
  assert.equal(rows[0].enterpriseId, "ent-1");
  assert.equal(rows[0].expires, Math.round(stored.expires));
  assert.equal(rows[0].refreshExpiresAt, Math.round(stored.refreshExpiresAt));
});

test("导入入库：0600、upsert by realm+uid、重复导入是更新不是堆积", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "accounts.json");
  const first = await importRows(parseImportPayload([entry()]).rows);
  assert.deepEqual(first, { added: 1, replaced: 0 });
  const file = ACCOUNTS_FILE();
  assert.equal(statSync(file).mode & 0o777, 0o600, "凭证文件 0600");
  const second = await importRows(parseImportPayload([
    entry({ access_token: "imp-access-rotated-bbbbccccddddeeee", auth_raw: { ...entry().auth_raw, accessToken: "imp-access-rotated-bbbbccccddddeeee" } })
  ]).rows);
  assert.deepEqual(second, { added: 0, replaced: 1 });
  const store = readStore();
  assert.equal(store.accounts.length, 1, "同一个 uid 只有一行");
  assert.equal(store.accounts[0].access, "imp-access-rotated-bbbbccccddddeeee", "新令牌覆盖旧令牌");
  // a refresh token the next export lacks must not erase the working one
  const third = await importRows(parseImportPayload([
    {
      uid: "u-imp-1", nickname: "无令牌的导出", access_token: "imp-access-no-refresh-eeeeffffgggg",
      expires_at: Math.floor(Date.now() / 1000) + 60, auth_raw: { domain: "www.codebuddy.cn" }
    }
  ]).rows);
  assert.deepEqual(third, { added: 0, replaced: 1 });
  assert.equal(readStore().accounts[0].refresh, "imp-refresh-token-aaaabbbbccccdddd", "没有 refresh 的行不抹掉已有的");
});

test("导入的账号出现在看板列表里，可续期，且与 Magpie 同 uid 时让位", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "accounts.json");
  await importRows(parseImportPayload([entry({ uid: "u-imp-9" })]).rows);
  const magpieDir = join(dir, "magpie");
  writeJSON(join(magpieDir, "plugin-auth.json"), { workbuddy: { type: "oauth", uid: "u-imp-9", accountId: "同一个人", access: "magpie-access", refresh: "magpie-refresh", expires: Date.now() + 86400_000 } });
  const config = { ...defaults, magpieDir, sources: { magpie: true, dsh: false, desktop: false } };
  const rows = listAccounts(config);
  assert.equal(rows.length, 1, "同 realm+uid 合成一行");
  assert.equal(rows[0].source, "magpie", "Magpie 可续期的登录优先");
  assert.equal(rows[0].alternates[0].source, "own", "导入的副本作回退");
  assert.equal(rows[0].renewable, true);
  // an import with no Magpie twin is its own row and is renewable here
  await importRows(parseImportPayload([entry({ uid: "u-imp-10" })]).rows);
  const two = listAccounts(config);
  const own = two.find(a => a.source === "own");
  assert.equal(own.id, "own:cn:u-imp-10");
  assert.equal(own.renewable, true, "导入账号由本插件续期");
  assert.equal(own.key, "own:cn:u-imp-10", "看板行的槽位来自 key");
  // disabledAccounts applies to imported rows as to any other
  const off = listAccounts({ ...config, disabledAccounts: ["own:cn:u-imp-10"] });
  assert.equal(off.find(a => a.source === "own").enabled, false);
});

test("pageRequest 的 import 分批暂存、最后一批入库、重放幂等、note 不含凭证", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "accounts.json");
  initialize(dir);
  const runner = new Runner(dir, { gap: 0, fetcher: async () => Response.json({ code: 0, data: {} }) });
  const importId = "diag-import-1";
  const ask = body => runner.pageRequest({ at: Date.now(), ...body });
  const first = await ask({ id: "b0", action: "import", importId, batch: 0, total: 2, accounts: [entry({ uid: "u-b-1" })] });
  assert.equal(first.ok, true);
  assert.equal(first.staged, 1);
  assert.equal(first.done, undefined, "还没到最后一批");
  // a replayed batch answers the same and must not stage twice
  const replay = await ask({ id: "b0-retry", action: "import", importId, batch: 0, total: 2, accounts: [entry({ uid: "u-b-1" })] });
  assert.equal(replay.staged, 1);
  const second = await ask({ id: "b1", action: "import", importId, batch: 1, total: 2, accounts: [entry({ uid: "u-b-2" })] });
  assert.equal(second.ok, true);
  assert.equal(second.done, true);
  assert.deepEqual([second.added, second.replaced], [2, 0]);
  const rows = listAccounts({ ...defaults, magpieDir: join(dir, "magpie"), sources: { magpie: true, dsh: false, desktop: false } });
  assert.equal(rows.filter(a => a.source === "own").length, 2);
  // the note the page reads, and the state file it is persisted in, carry
  // counts only — never the credentials that rode in on the request
  for (const answer of [first, second]) assert.ok(!/imp-access-token|imp-refresh-token/.test(JSON.stringify(answer)));
  assert.ok(!/imp-access-token|imp-refresh-token/.test(readJSON(join(dir, "state.json")) ? JSON.stringify(readJSON(join(dir, "state.json"))) : "{}"));
  // a stale session is refused rather than half-imported
  const stale = await ask({ id: "b9", action: "import", importId: "stale-session", batch: 1, total: 2, accounts: [entry({ uid: "u-b-3" })] });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /导入批次无效|会话/);
});

test("own-remove 只删导入的行，Magpie 的文件一字不动", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ownFile = join(dir, "accounts.json");
  process.env.WORKBUDDY_PRO_OWN_FILE = ownFile;
  initialize(dir); mkdirSync(join(dir, "magpie"));
  const authFile = join(dir, "magpie", "plugin-auth.json");
  writeJSON(authFile, { workbuddy: { type: "oauth", uid: "u-mag", accountId: "mag", access: "mag-access", refresh: "mag-refresh", expires: Date.now() + 86400_000 } });
  await importRows(parseImportPayload([entry({ uid: "u-imp-del" })]).rows);
  const before = readFileSync(authFile, "utf8");
  const runner = new Runner(dir, { gap: 0, fetcher: async () => Response.json({ code: 0, data: {} }) });
  const answer = await runner.pageRequest({ id: "rm1", at: Date.now(), action: "own-remove", account: "own:cn:u-imp-del" });
  assert.equal(answer.ok, true);
  assert.equal(existsSync(ownFile) ? readStore().accounts.length : 0, 0, "导入的行已删");
  assert.equal(readFileSync(authFile, "utf8"), before, "Magpie 的文件一字不动");
  const again = await runner.pageRequest({ id: "rm2", at: Date.now(), action: "own-remove", account: "own:cn:u-imp-del" });
  assert.equal(again.ok, false);
  assert.match(again.error, /没有这个导入的账号/);
});

test("importRows 并发由锁串行：两笔同时写不丢行", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "accounts.json");
  const a = importRows(parseImportPayload([entry({ uid: "u-par-1" })]).rows);
  const b = importRows(parseImportPayload([entry({ uid: "u-par-2", nickname: "并行乙" })]).rows);
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual([ra.added, rb.added], [1, 1]);
  assert.equal(readStore().accounts.length, 2);
});

test("removeOwn 删除后 own 账号从列表消失", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "accounts.json");
  await importRows(parseImportPayload([entry({ uid: "u-imp-gone" })]).rows);
  const config = { ...defaults, sources: { magpie: true, dsh: false, desktop: false } };
  assert.equal(listAccounts(config).filter(a => a.source === "own").length, 1);
  await removeOwn("cn", "u-imp-gone");
  assert.equal(listAccounts(config).filter(a => a.source === "own").length, 0);
});

test("导入的账号续期写回自己的库；Magpie 的文件一字不动；被改过的行拒绝覆盖", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "accounts.json");
  await importRows(parseImportPayload([entry({
    uid: "u-renew",
    access_token: "renew-access-old-aaaaaaaaaaaa",
    refresh_token: "renew-refresh-old-bbbbbbbbbbbb",
    expires_at: Math.floor(Date.now() / 1000) - 60,
    auth_raw: { ...entry().auth_raw, accessToken: "renew-access-old-aaaaaaaaaaaa", refreshToken: "renew-refresh-old-bbbbbbbbbbbb" }
  })]).rows);
  const magpieDir = join(dir, "magpie");
  writeJSON(join(magpieDir, "plugin-auth.json"), { workbuddy: { type: "oauth", uid: "u-mag", accountId: "mag", access: "mag-access", refresh: "mag-refresh", expires: Date.now() + 86400_000 } });
  const magpieBefore = readFileSync(join(magpieDir, "plugin-auth.json"), "utf8");
  const config = { ...defaults, magpieDir, accountLockDir: dir, sources: { magpie: true, dsh: false, desktop: false } };
  const account = listAccounts(config).find(a => a.id === "own:cn:u-renew");
  const calls = [];
  const client = new WorkBuddyClient(account, config, {
    gap: 0,
    wait: async () => {},
    fetcher: async url => {
      calls.push(url);
      return Response.json({ code: 0, data: { accessToken: "renew-access-new-cccccccccccc", refreshToken: "renew-refresh-new-dddddddddddd", expiresIn: 86_400 } });
    }
  });
  assert.equal(await client.refresh(true), true);
  const row = readStore().accounts.find(a => a.uid === "u-renew");
  assert.equal(row.access, "renew-access-new-cccccccccccc", "新 access 写回自己的库");
  assert.equal(row.refresh, "renew-refresh-new-dddddddddddd", "新 refresh 写回自己的库");
  assert.ok(row.expires > Date.now(), "到期时间来自续期响应");
  assert.equal(readFileSync(join(magpieDir, "plugin-auth.json"), "utf8"), magpieBefore, "Magpie 的文件一字不动");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/v2\/plugin\/auth\/token\/refresh$/);
  // a row edited while the renewal was in flight is not overwritten
  const nextAuth = { access: "x".repeat(24), refresh: "y".repeat(24), expires: Date.now(), refreshExpiresAt: 0, tokenType: "Bearer", domain: "" };
  await assert.rejects(() => saveOwnAuth({ realm: "cn", auth: { uid: "u-renew" } }, nextAuth, "not-the-current-refresh"), /被修改/);
  await assert.rejects(() => saveOwnAuth({ realm: "cn", auth: { uid: "u-gone" } }, nextAuth, ""), /已从本插件移除/);
});
