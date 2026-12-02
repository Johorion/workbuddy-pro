import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAccounts, magpieAccounts, parseDshCredentials, uidFromToken } from "../lib/accounts.mjs";
import { defaults } from "../lib/store.mjs";

// The own account store is per-test: point it at this fixture, never the real one.
process.env.WORKBUDDY_PRO_OWN_FILE = join(mkdtempSync(join(tmpdir(), "wb-pro-own-")), "accounts.json");

function store(t, auths) {
  const dir = mkdtempSync(join(tmpdir(), "wb-pro-accounts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(auths, null, 2));
  return { dir, file: join(dir, "plugin-auth.json"), config: { ...defaults, magpieDir: dir, sources: { magpie: true, dsh: false, desktop: false } } };
}

test("a stored sign-in that can renew outranks a bare import with a later expiry", t => {
  const { config } = store(t, {
    "workbuddy": { type: "oauth", uid: "u1", access: "imported", expires: Date.now() + 30 * 86400_000 },
    "workbuddy#own": { type: "oauth", uid: "u1", access: "own", refresh: "r", expires: Date.now() + 86400_000 }
  });
  const [account] = listAccounts(config);
  assert.equal(account.auth.access, "own");
  assert.equal(account.copies, 1);
  assert.equal(account.renewable, true);
});

test("a URL-safe base64 token claim gives the uid when the JSON never named one", () => {
  const claims = Buffer.from(JSON.stringify({ sub: "bb1ab5c8-e7bb-43c6-a42e-a8f4e6c012f2" })).toString("base64url");
  const token = `head.${claims}.sig`;
  assert.equal(uidFromToken(token), "bb1ab5c8-e7bb-43c6-a42e-a8f4e6c012f2");
  assert.equal(uidFromToken("garbage"), "");
  assert.equal(uidFromToken(""), "");
});

test("magpie accounts include both builds and an API key, and skip a tokenless desktop marker", t => {
  const { config } = store(t, {
    "workbuddy": { type: "oauth", uid: "u1", access: "a1", accountId: "国内" },
    "workbuddy#two": { type: "oauth", uid: "u2", access: "a2", enterpriseId: "ent" },
    "workbuddy-ai": { type: "oauth", uid: "g1", access: "b1", accountId: "国际" },
    "workbuddy#key": { type: "api", key: "abcdefgh1234", accountId: "" },
    "workbuddy#desk": { type: "oauth", source: "desktop", uid: "u3", accountId: "桌面" },
    "other": { type: "api", key: "not-ours" }
  });
  const rows = magpieAccounts(config.magpieDir);
  // The desktop marker has no token (Magpie reads the app's file itself), so this
  // plugin leaves it out rather than showing a row that can never work.
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(r => r.realm), ["cn", "cn", "ai", "cn"]);
  const key = rows.find(r => r.note === "API key");
  assert.equal(key.auth.uid, "anonymous_efgh1234");
  assert.equal(key.readOnly, true);
  assert.equal(rows.find(r => r.id.endsWith("#desk")), undefined, "a tokenless desktop marker is skipped");
  assert.equal(rows.find(r => r.id === "magpie:workbuddy#two").auth.enterpriseId, "ent");
});

test("one person across sources yields one row, and a revoked copy falls back to another", t => {
  const { config } = store(t, {
    "workbuddy#imported-u1": { type: "oauth", uid: "u1", access: "revoked", expires: Date.now() + 86400_000 },
    "workbuddy#own": { type: "oauth", uid: "u1", access: "live", refresh: "r", expires: Date.now() + 3600_000 }
  });
  const [row] = listAccounts({ ...config, sources: { magpie: true, dsh: false, desktop: false } });
  assert.equal(row.auth.access, "live");
  assert.deepEqual(row.alternates.map(a => a.auth.access), ["revoked"]);
});

test("disabled accounts are reported but not executable", t => {
  const { config } = store(t, { "workbuddy#own": { type: "oauth", uid: "u1", access: "a", refresh: "r" } });
  const [row] = listAccounts({ ...config, disabledAccounts: ["magpie:workbuddy#own"] });
  assert.equal(row.enabled, false);
});
