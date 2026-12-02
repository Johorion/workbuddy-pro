// The provider-account sync: imported rows become Magpie provider accounts
// through the host's auth.set. Fixtures are synthetic; a real plugin-auth.json
// never belongs in this repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, writeJSON } from "../lib/store.mjs";
import { listAccounts } from "../lib/accounts.mjs";
import { importRows, parseImportPayload, readStore } from "../lib/own-accounts.mjs";
import { syncImportedAccounts } from "../lib/sync.mjs";

// One own-store row in the shape importRows stores.
const row = over => ({
  realm: "cn",
  uid: "u-own-1",
  name: "名字甲",
  access: "sync-access-token-aaaaaaaaaaaa",
  refresh: "sync-refresh-token-bbbbbbbbbbbb",
  expires: Date.now() + 30 * 86400_000,
  refreshExpiresAt: Date.now() + 60 * 86400_000,
  tokenType: "Bearer",
  domain: "www.codebuddy.cn",
  addedAt: Date.now() - 60_000,
  ...over
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "own.json");
  const authFile = join(dir, "plugin-auth.json");
  writeJSON(authFile, {
    workbuddy: { type: "oauth", uid: "u-mag-cn", accountId: "mag-cn", access: "a", refresh: "r", expires: Date.now() + 300 * 86400_000 },
    "workbuddy-ai#slot1": { type: "oauth", uid: "u-mag-ai", accountId: "mag-ai", access: "a", refresh: "r", expires: Date.now() + 300 * 86400_000 },
    qoder: { type: "oauth", uid: "u-other", access: "a" }
  });
  // The fake client is the host's changeAuth in miniature: record the call and
  // apply it, so later reads and idempotence behave like the real thing.
  const calls = [];
  const client = {
    auth: {
      set: async opts => {
        calls.push({ id: opts.path.id, body: opts.body });
        const all = JSON.parse(readFileSync(authFile, "utf8"));
        all[opts.path.id] = opts.body;
        writeJSON(authFile, all);
        return { data: true };
      }
    }
  };
  return { dir, authFile, client, calls };
}

test("缺失的行按 realm 同步成 provider#uid，正文与 Magpie 条目同形", async t => {
  const { dir, authFile, client, calls } = fixture(t);
  await importRows([row(), row({ realm: "ai", uid: "u-own-2", name: "名字乙", domain: "www.workbuddy.ai" })]);
  const answer = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([answer.synced, answer.updated], [2, 0]);
  assert.deepEqual(calls.map(c => c.id).sort(), ["workbuddy#u-own-1", "workbuddy-ai#u-own-2"]);
  const body = calls.find(c => c.id === "workbuddy#u-own-1").body;
  assert.equal(body.type, "oauth");
  assert.equal(body.access, "sync-access-token-aaaaaaaaaaaa");
  assert.equal(body.refresh, "sync-refresh-token-bbbbbbbbbbbb");
  assert.equal(body.uid, "u-own-1");
  assert.equal(body.accountId, "名字甲");
  assert.equal(body.domain, "www.codebuddy.cn");
  assert.equal(body.tokenType, "Bearer");
  const all = JSON.parse(readFileSync(authFile, "utf8"));
  assert.equal(all.qoder.uid, "u-other", "无关供应商一字不动");
  assert.equal(all.workbuddy.uid, "u-mag-cn", "已有账号一字不动");
});

test("已有同 uid 的键跳过：裸键与 #键都算，续期权同样交回 Magpie", async t => {
  const { dir, client, calls } = fixture(t);
  await importRows([row({ uid: "u-mag-cn" }), row({ realm: "ai", uid: "u-mag-ai" })]);
  const answer = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([answer.synced, answer.updated], [0, 0]);
  assert.deepEqual(calls, []);
  assert.equal(answer.marked, 2, "两行都标记为 Magpie 续期");
  assert.ok(readStore().accounts.every(a => a.syncedAt > 0));
});

test("rescue：导出严格更新时只换令牌字段，名字保留", async t => {
  const { dir, authFile, client, calls } = fixture(t);
  await importRows([row({ uid: "u-dead", access: "new-access-token-cccccccc", refresh: "new-refresh-token-dddddddd", name: "新名" })]);
  const all = JSON.parse(readFileSync(authFile, "utf8"));
  all["workbuddy#u-dead"] = { type: "oauth", uid: "u-dead", accountId: "旧名", access: "old-access", refresh: "old-refresh", expires: Date.now() + 1000 };
  writeJSON(authFile, all);
  const answer = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([answer.synced, answer.updated], [0, 1]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "workbuddy#u-dead");
  const body = calls[0].body;
  assert.equal(body.accountId, "旧名", "accountName 不被导出覆盖");
  assert.equal(body.access, "new-access-token-cccccccc");
  assert.equal(body.refresh, "new-refresh-token-dddddddd");
  assert.ok(body.expires > Date.now() + 29 * 86400_000);
  assert.equal(JSON.parse(readFileSync(authFile, "utf8"))["workbuddy#u-dead"].access, "new-access-token-cccccccc");
});

test("rescue 不碰健康的副本：Magpie 的更新就不动", async t => {
  const { dir, authFile, client, calls } = fixture(t);
  await importRows([row({ uid: "u-live", expires: Date.now() + 30 * 86400_000 })]);
  const all = JSON.parse(readFileSync(authFile, "utf8"));
  all["workbuddy#u-live"] = { type: "oauth", uid: "u-live", accountId: "live", access: "a", refresh: "r", expires: Date.now() + 300 * 86400_000 };
  writeJSON(authFile, all);
  const answer = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([answer.synced, answer.updated], [0, 0]);
  assert.deepEqual(calls, []);
});

test("plugin-auth.json 读不了就中止，绝不盲写", async t => {
  const { dir, authFile, client, calls } = fixture(t);
  await importRows([row()]);
  writeFileSync(authFile, "{oops");
  const answer = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([answer.synced, answer.updated], [0, 0]);
  assert.match(answer.reason, /读取失败/);
  assert.deepEqual(calls, []);
});

test("幂等：第二次同步不再写", async t => {
  const { dir, client, calls } = fixture(t);
  await importRows([row(), row({ realm: "ai", uid: "u-own-2" })]);
  await syncImportedAccounts(client, { magpieDir: dir });
  assert.equal(calls.length, 2);
  const again = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([again.synced, again.updated], [0, 0]);
  assert.equal(calls.length, 2);
});

test("同步后 own 行只读、续期权交回 Magpie；重新导入保留同步标记", async t => {
  const { dir, client } = fixture(t);
  await importRows([row()]);
  await syncImportedAccounts(client, { magpieDir: dir });
  assert.ok(readStore().accounts[0].syncedAt > 0, "自有库行记下 syncedAt");
  const config = { ...defaults, magpieDir: dir, sources: { magpie: true, dsh: false, desktop: false } };
  // the sync wrote the row into the family, so the merged row is Magpie's now
  // (the fixture's unrelated magpie accounts are rows too)
  const merged = listAccounts(config);
  const mine = merged.find(a => a.realm === "cn" && a.auth.uid === "u-own-1");
  assert.ok(mine, "导入的行在看板上");
  assert.equal(mine.source, "magpie", "同步后主副本是 Magpie 的");
  assert.equal(mine.renewable, true, "由 Magpie 续期");
  assert.equal(mine.alternates[0].source, "own", "导入副本作回退");
  assert.equal(mine.alternates[0].readOnly, true, "回退副本只读");
  // without Magpie's store in view, the imported row is alone and read-only
  const empty = mkdtempSync(join(tmpdir(), "wb-pro-sync-empty-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const alone = listAccounts({ ...config, magpieDir: empty }).find(a => a.source === "own");
  assert.equal(alone.readOnly, true, "已同步的副本只读");
  assert.equal(alone.renewable, false, "续期权交给 Magpie");
  assert.match(alone.note, /已同步到 Magpie/);
  // re-importing a fresher export keeps the sync stamp
  await importRows(parseImportPayload([{
    uid: "u-own-1", nickname: "重导入", access_token: "sync-access-token-eeeeeeeeeeee", expires_at: Math.floor(Date.now() / 1000) + 86400,
    auth_raw: { domain: "www.codebuddy.cn", accessToken: "sync-access-token-eeeeeeeeeeee", refreshToken: "sync-refresh-token-ffffffffff" }
  }]).rows);
  assert.ok(readStore().accounts[0].syncedAt > 0, "重新导入不抹掉同步标记");
  const after = listAccounts(config);
  assert.equal(after.filter(a => a.realm === "cn" && a.auth.uid === "u-own-1").length, 1, "重导入仍合成一行");
});

test("没有 auth.set 的宿主：明确说不能同步，不抛错", async t => {
  const { dir } = fixture(t);
  await importRows([row()]);
  const answer = await syncImportedAccounts({}, { magpieDir: dir });
  assert.deepEqual([answer.synced, answer.updated], [0, 0]);
  assert.match(answer.reason, /auth\.set/);
});

test("plugin-auth.json 不存在：全部行视为缺失", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.WORKBUDDY_PRO_OWN_FILE = join(dir, "own.json");
  await importRows([row(), row({ realm: "ai", uid: "u-own-2" })]);
  const calls = [];
  const client = { auth: { set: async opts => { calls.push(opts.path.id); } } };
  const answer = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([answer.synced, answer.updated], [2, 0]);
  assert.deepEqual(calls.sort(), ["workbuddy#u-own-1", "workbuddy-ai#u-own-2"]);
});

test("从 Magpie 移除后不复活：插件副本恢复续期权", async t => {
  const { dir, authFile, client, calls } = fixture(t);
  await importRows([row()]);
  await syncImportedAccounts(client, { magpieDir: dir });
  assert.equal(calls.length, 1);
  // removed over there: the entry disappears from Magpie's store
  const all = JSON.parse(readFileSync(authFile, "utf8"));
  delete all["workbuddy#u-own-1"];
  writeJSON(authFile, all);
  const after = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([after.synced, after.unsynced], [0, 1]);
  assert.equal(calls.length, 1, "没有写回");
  const stored = readStore().accounts[0];
  assert.equal(stored.syncedAt, 0);
  assert.ok(stored.unsyncedAt > 0);
  const empty = mkdtempSync(join(tmpdir(), "wb-pro-sync-empty-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const view = listAccounts({ ...defaults, magpieDir: empty, sources: { magpie: true, dsh: false, desktop: false } })[0];
  assert.equal(view.source, "own");
  assert.equal(view.renewable, true, "只剩这一份登录，恢复由本插件续期");
  assert.match(view.note, /已从 Magpie 移除/);
  // and it stays removed: no resurrection on later syncs
  const again = await syncImportedAccounts(client, { magpieDir: dir });
  assert.equal(again.synced, 0);
  assert.equal(calls.length, 1);
});

test("uid 重新出现在 Magpie（在那边重新登录）则重新接管", async t => {
  const { dir, authFile, client, calls } = fixture(t);
  await importRows([row()]);
  await syncImportedAccounts(client, { magpieDir: dir });
  const all = JSON.parse(readFileSync(authFile, "utf8"));
  delete all["workbuddy#u-own-1"];
  writeJSON(authFile, all);
  await syncImportedAccounts(client, { magpieDir: dir });
  // the user signs in over there: same uid, fresh entry
  all["workbuddy"] = { type: "oauth", uid: "u-own-1", accountId: "在那边登录", access: "a", refresh: "r", expires: Date.now() + 300 * 86400_000 };
  writeJSON(authFile, all);
  const back = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([back.synced, back.marked], [0, 1]);
  const stored = readStore().accounts[0];
  assert.ok(stored.syncedAt > 0 && stored.unsyncedAt === 0, "重新标记为 Magpie 续期");
});

test("重新导入会重置移除标记：下一次同步加回", async t => {
  const { dir, authFile, client, calls } = fixture(t);
  await importRows([row()]);
  await syncImportedAccounts(client, { magpieDir: dir });
  const all = JSON.parse(readFileSync(authFile, "utf8"));
  delete all["workbuddy#u-own-1"];
  writeJSON(authFile, all);
  await syncImportedAccounts(client, { magpieDir: dir });
  assert.ok(readStore().accounts[0].unsyncedAt > 0);
  // a fresh export is intent to use the account again
  await importRows(parseImportPayload([{
    uid: "u-own-1", nickname: "重导入", access_token: "sync-access-token-eeeeeeeeeeee", expires_at: Math.floor(Date.now() / 1000) + 86400,
    auth_raw: { domain: "www.codebuddy.cn", accessToken: "sync-access-token-eeeeeeeeeeee", refreshToken: "sync-refresh-token-ffffffffff" }
  }]).rows);
  assert.equal(readStore().accounts[0].unsyncedAt, 0, "移除标记被新导出重置");
  const back = await syncImportedAccounts(client, { magpieDir: dir });
  assert.equal(back.synced, 1, "重新同步进供应商");
  assert.equal(calls.filter(c => c.id === "workbuddy#u-own-1").length, 2);
});

test("rescue 不碰 api 键与桌面标记", async t => {
  const { dir, authFile, client, calls } = fixture(t);
  await importRows([row({ uid: "u-api", expires: Date.now() + 30 * 86400_000 }), row({ uid: "u-desk", expires: Date.now() + 30 * 86400_000 })]);
  const all = JSON.parse(readFileSync(authFile, "utf8"));
  all["workbuddy#u-api"] = { type: "api", uid: "u-api", key: "sk-xx", access: "sk-xx" };
  all["workbuddy#u-desk"] = { type: "oauth", source: "desktop", uid: "u-desk", access: "", expires: 0 };
  writeJSON(authFile, all);
  const answer = await syncImportedAccounts(client, { magpieDir: dir });
  assert.deepEqual([answer.synced, answer.updated], [0, 0]);
  assert.deepEqual(calls, []);
  const after = JSON.parse(readFileSync(authFile, "utf8"));
  assert.equal(after["workbuddy#u-api"].type, "api", "api 键保持原样");
  assert.equal(after["workbuddy#u-desk"].source, "desktop", "桌面标记保持原样");
});

test("一行失败不影响其余行，失败原因在结果里", async t => {
  const { dir, client } = fixture(t);
  await importRows([row({ uid: "u-bad" }), row({ uid: "u-good" })]);
  const client2 = {
    auth: {
      set: async opts => {
        if (opts.path.id.endsWith("u-bad")) throw new Error("宿主拒绝");
        const all = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"));
        all[opts.path.id] = opts.body;
        writeJSON(join(dir, "plugin-auth.json"), all);
        return { data: true };
      }
    }
  };
  const answer = await syncImportedAccounts(client2, { magpieDir: dir });
  assert.equal(answer.synced, 1);
  assert.equal(answer.errors.length, 1);
  assert.match(answer.errors[0], /workbuddy#u-bad: 宿主拒绝/);
  assert.ok(readStore().accounts.find(a => a.uid === "u-good").syncedAt > 0, "其余行照常入库");
  assert.equal(readStore().accounts.find(a => a.uid === "u-bad").syncedAt, 0, "失败行不带标记，下次重试");
});
