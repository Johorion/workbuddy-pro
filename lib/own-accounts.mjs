// The plugin's own account store: the sign-ins a user imported from another
// tool's export. Magpie's plugin-auth.json, DeepSeek Harness's credentials and
// the desktop app are places a sign-in may be *found*, but none of them is this
// plugin's to own — and a pool export belongs to none of them at all. Imported
// rows live here so the plugin can renew them in place, and so removing one is
// a row deletion rather than a hand edit.
//
// WORKBUDDY_PRO_OWN_FILE lets a test point the store at a fixture; the service
// itself always uses its data directory.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dataDir, readJSON, writeJSON, withLock } from "./store.mjs";

export const ACCOUNTS_FILE = () => process.env.WORKBUDDY_PRO_OWN_FILE || join(dataDir, "accounts.json");

export const emptyStore = () => ({ version: 1, accounts: [] });

export function readStore(file = ACCOUNTS_FILE()) {
  if (!existsSync(file)) return emptyStore();
  const got = readJSON(file);
  if (!got || !Array.isArray(got.accounts)) throw new Error("accounts.json 结构不对（缺 accounts 列表）");
  // A hand-edited file with a null entry must not break a read.
  return { version: 1, accounts: got.accounts.filter(a => a && typeof a === "object" && !Array.isArray(a)) };
}

export function writeStore(store, file = ACCOUNTS_FILE()) {
  writeJSON(file, { version: 1, accounts: store.accounts });
}

// One stored sign-in: what the vendor gave, and nothing derived. syncedAt is
// when the row was synced into Magpie's provider store — from then on Magpie
// renews that sign-in and this copy is a read-only fallback.
export function toStored(row) {
  return {
    realm: row.realm === "ai" ? "ai" : "cn",
    uid: String(row.uid || "").trim(),
    name: String(row.name || row.uid || ""),
    enterpriseId: String(row.enterpriseId || ""),
    domain: String(row.domain || ""),
    access: String(row.access || ""),
    refresh: String(row.refresh || ""),
    expires: Number(row.expires) || 0,
    refreshExpiresAt: Number(row.refreshExpiresAt) || 0,
    tokenType: String(row.tokenType || "Bearer"),
    addedAt: Number(row.addedAt) || Date.now(),
    syncedAt: Number(row.syncedAt) || 0,
    unsyncedAt: Number(row.unsyncedAt) || 0
  };
}

export function fromStored(row, { file = ACCOUNTS_FILE() } = {}) {
  if (!row || !row.realm || !row.access) return null;
  const uid = String(row.uid || "").trim();
  if (!uid) return null;
  const synced = Number(row.syncedAt) > 0;
  const unsynced = Number(row.unsyncedAt) > 0;
  return {
    id: `own:${row.realm}:${uid}`,
    realm: row.realm === "ai" ? "ai" : "cn",
    name: String(row.name || uid),
    source: "own",
    file,
    key: `own:${row.realm}:${uid}`,
    // Once the row lives in Magpie's provider store, Magpie renews it; this
    // copy is a fallback, and rotating its refresh token would sign Magpie's
    // copy out. After the account is removed over there, this copy is the only
    // one left and renews again.
    readOnly: synced,
    note: synced ? "导入的账号（已同步到 Magpie，由 Magpie 续期）"
      : unsynced ? "导入的账号（已从 Magpie 移除，由本插件续期）"
      : "导入的账号",
    addedAt: Number(row.addedAt) || 0,
    auth: {
      access: String(row.access),
      refresh: String(row.refresh || ""),
      expires: Number(row.expires) || 0,
      refreshExpiresAt: Number(row.refreshExpiresAt) || 0,
      tokenType: String(row.tokenType || "Bearer"),
      uid,
      domain: String(row.domain || ""),
      enterpriseId: String(row.enterpriseId || "")
    }
  };
}

export function find(store, realm, uid) {
  return store.accounts.find(a => a.realm === realm && a.uid === uid) || null;
}

// Adding or replacing a row. The same person imported twice (a fresh export
// with rotated tokens) replaces the old row rather than piling up copies — and
// a row that arrives without a refresh token must not erase a working one. A
// rotated refresh token brings its own expiry: the old one describes a token
// that is no longer there. syncedAt survives a re-import: the copy in Magpie's
// provider store keeps being the renewed one regardless of what the export
// carries.
export function upsert(store, row) {
  const stored = toStored(row);
  const previous = store.accounts.find(a => a.realm === stored.realm && a.uid === stored.uid);
  const keepRefresh = !stored.refresh;
  const merged = {
    ...stored,
    refresh: keepRefresh ? previous?.refresh || "" : stored.refresh,
    refreshExpiresAt: keepRefresh ? previous?.refreshExpiresAt || 0 : stored.refreshExpiresAt,
    // A fresh export is intent to use the account again: the "removed from
    // Magpie" marker resets so the next sync may add it back. The sync stamp
    // survives — Magpie's copy stays the renewed one until then.
    syncedAt: stored.syncedAt || previous?.syncedAt || 0,
    unsyncedAt: stored.unsyncedAt || 0
  };
  return { version: 1, accounts: [...store.accounts.filter(a => !(a.realm === stored.realm && a.uid === stored.uid)), merged] };
}

export function remove(store, realm, uid) {
  return { version: 1, accounts: store.accounts.filter(a => !(a.realm === realm && a.uid === uid)) };
}

// ---- import ------------------------------------------------------------------

// A JWT's payload claims, or {} for anything that isn't one. Only read for
// hints (the uid's `sub`, the issuer) — never trusted beyond that.
export function jwtClaims(token) {
  const part = String(token || "").split(".")[1];
  if (!part) return {};
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch { return {}; }
}

// Which build a sign-in belongs to. The export names a domain; when it doesn't,
// the access token's issuer usually does (…/auth/realms/<x> on either build).
export function realmOf(domain, token) {
  const d = String(domain || "").toLowerCase();
  if (/workbuddy\.ai|codebuddy\.ai/.test(d)) return "ai";
  if (/workbuddy\.cn|codebuddy\.cn|copilot\.tencent/.test(d)) return "cn";
  const iss = String(jwtClaims(token).iss || "").toLowerCase();
  if (/workbuddy\.ai|codebuddy\.ai/.test(iss)) return "ai";
  if (/workbuddy\.cn|codebuddy\.cn|copilot/.test(iss)) return "cn";
  return "";
}

// An exported file's expires may be seconds or milliseconds; a file that names
// neither leaves it at 0 (the board then reads the token's own exp when asked).
const toMillis = v => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
};

// One entry of an external export → a row for the store, or a reason it can't
// be used. The shapes seen in the wild: flat fields plus an `auth_raw` object
// with the vendor's own spelling, and a `profile_raw` with the profile. This
// plugin's own stored rows (realm/access/refresh at the top level) are accepted
// too, so an accounts.json can be carried between machines.
export function normalizeExternal(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "不是对象" };
  const auth = raw.auth_raw && typeof raw.auth_raw === "object" ? raw.auth_raw : {};
  const who = raw.profile_raw && typeof raw.profile_raw === "object" ? raw.profile_raw : {};
  const pick = (...vals) => {
    for (const v of vals) {
      const s = String(v ?? "").trim();
      if (s) return s;
    }
    return "";
  };
  const access = pick(raw.access_token, auth.accessToken, raw.access);
  if (!access) return { error: "缺少 access_token" };
  if (access.length < 20) return { error: "access_token 太短，不像登录凭证" };
  const uid = pick(raw.uid, who.uid, jwtClaims(access).sub);
  if (!uid) return { error: "无法确定 uid（字段里没有，令牌里也读不出）" };
  const domain = pick(auth.domain, raw.domain);
  // A row this plugin wrote already names its build; an external export's
  // domain (or the token's issuer) decides.
  const declared = raw.realm === "ai" || raw.realm === "cn" ? raw.realm : "";
  const realm = declared || realmOf(domain, access);
  if (!realm) return { error: `无法判断国内版/国际版（domain=${domain ? "未知域" : "空"}，令牌里也没有签发方）` };
  const refresh = pick(raw.refresh_token, auth.refreshToken, raw.refresh);
  const refreshExpiresAt = toMillis(auth.refreshExpiresIn ? Date.now() / 1000 + Number(auth.refreshExpiresIn) : 0)
    || toMillis(raw.refreshExpiresAt)
    || toMillis(jwtClaims(refresh).exp);
  const expiresIn = toMillis(auth.expiresIn ? Date.now() / 1000 + Number(auth.expiresIn) : 0);
  return {
    row: {
      realm,
      uid,
      name: pick(raw.nickname, who.nickname, who.phoneNumber, raw.email, raw.name) || uid,
      enterpriseId: pick(who.enterpriseId, raw.enterpriseId),
      domain,
      access,
      refresh,
      expires: toMillis(raw.expires_at) || toMillis(auth.expiresAt) || expiresIn || toMillis(raw.expires),
      refreshExpiresAt,
      tokenType: pick(raw.token_type, auth.tokenType, raw.tokenType) || "Bearer",
      addedAt: toMillis(raw.created_at) || toMillis(raw.addedAt) || Date.now()
    }
  };
}

// A whole import payload → store rows. Accepts the external tool's array (or
// {accounts:[…]}), or this plugin's own export shape. Every rejected row comes
// back with a reason; the rest still import.
export function parseImportPayload(payload) {
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.accounts) ? payload.accounts
    : payload && typeof payload === "object" && !Array.isArray(payload) ? [payload]
    : null;
  if (!rows) throw new Error("导入内容既不是数组也没有 accounts 列表");
  const out = [], problems = [];
  rows.forEach((raw, i) => {
    const got = normalizeExternal(raw);
    if (got.error) problems.push(`第 ${i + 1} 条：${got.error}`);
    else out.push(got.row);
  });
  return { rows: out, problems };
}

// Merge rows into the store under its lock, so an import racing a renewal
// cannot lose either.
export async function importRows(rows) {
  return withLock(`${ACCOUNTS_FILE()}.lock`, 10_000, async () => {
    const store = readStore();
    let added = 0, replaced = 0;
    let next = store;
    for (const row of rows) {
      const existed = !!find(next, row.realm, row.uid);
      next = upsert(next, row);
      existed ? replaced++ : added++;
    }
    if (rows.length) writeStore(next);
    return { added, replaced };
  });
}

export async function saveOwnAuth(account, next, expectedRefresh = account.auth.refresh) {
  await withLock(`${ACCOUNTS_FILE()}.lock`, 10_000, async () => {
    const store = readStore();
    const row = find(store, account.realm, account.auth.uid);
    if (!row) throw Object.assign(new Error("导入的账号已从本插件移除，未写回新令牌"), { conflict: true });
    if (String(row.refresh || "") !== String(expectedRefresh || "")) {
      throw Object.assign(new Error("账号在续期期间被修改，未写回新令牌"), { conflict: true });
    }
    row.access = next.access; row.refresh = next.refresh; row.expires = next.expires;
    row.refreshExpiresAt = next.refreshExpiresAt; row.tokenType = next.tokenType; row.domain = next.domain;
    writeStore(store);
  });
}

export async function removeOwn(realm, uid) {
  return withLock(`${ACCOUNTS_FILE()}.lock`, 10_000, async () => {
    const store = readStore();
    const had = !!find(store, realm, uid);
    if (had) writeStore(remove(store, realm, uid));
    return had;
  });
}

// The row now lives in Magpie's provider store: stamp it, so this copy stops
// renewing (Magpie's is the one that rotates the refresh token from here on).
export async function markSynced(realm, uid, at = Date.now()) {
  return withLock(`${ACCOUNTS_FILE()}.lock`, 10_000, async () => {
    const store = readStore();
    const row = find(store, realm, uid);
    if (!row) return false;
    row.syncedAt = at;
    row.unsyncedAt = 0;
    writeStore(store);
    return true;
  });
}

// The account was removed from Magpie's store: record that, so the sync never
// adds it back behind the user's back — and this copy renews again, being the
// only one left.
export async function markUnsynced(realm, uid, at = Date.now()) {
  return withLock(`${ACCOUNTS_FILE()}.lock`, 10_000, async () => {
    const store = readStore();
    const row = find(store, realm, uid);
    if (!row) return false;
    row.syncedAt = 0;
    row.unsyncedAt = at;
    writeStore(store);
    return true;
  });
}

// Write tokens a rescue obtained (possibly from this row's or another copy's
// refresh token) into this row. The row keeps its sync stamps: the store that
// owns renewal may have moved, but the fallback copy stays as fresh as the
// sign-in it mirrors.
export async function mirrorOwnAuth(realm, uid, next) {
  return withLock(`${ACCOUNTS_FILE()}.lock`, 10_000, async () => {
    const store = readStore();
    const row = find(store, realm, uid);
    if (!row) return false;
    const access = String(next.access || "");
    if (!access) return false;
    row.access = access;
    if (next.refresh) row.refresh = String(next.refresh);
    if (Number(next.expires)) row.expires = Number(next.expires);
    if (Number(next.refreshExpiresAt)) row.refreshExpiresAt = Number(next.refreshExpiresAt);
    if (next.tokenType) row.tokenType = String(next.tokenType);
    if (next.domain) row.domain = String(next.domain);
    writeStore(store);
    return true;
  });
}
