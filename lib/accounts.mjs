// Account discovery. The sign-ins are not this plugin's to keep: it reads the
// ones that already exist — Magpie's own plugin-auth.json (what its WorkBuddy
// plugins signed in), DeepSeek Harness's credentials (the China build signed
// in there), and the WorkBuddy desktop app's file (read-only; 5.6 and later
// keep it encrypted). Nothing here writes a token back except a renewal this
// plugin is allowed to make for the Magpie store, and that goes through
// Magpie's own lock and backup file.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { dataDir, dshFile, magpieDir, readJSON, writeJSON, withLock } from "./store.mjs";
import {
  fromStored as ownFromStored, readStore as ownReadStore,
  saveOwnAuth as ownWriteBack, removeOwn as ownRemove, importRows
} from "./own-accounts.mjs";


const CN = { realm: "cn", provider: "workbuddy", endpoint: "https://copilot.tencent.com", home: "https://www.workbuddy.cn" };
const AI = { realm: "ai", provider: "workbuddy-ai", endpoint: "https://www.workbuddy.ai", home: "https://www.workbuddy.ai" };
export const REALMS = { cn: CN, ai: AI };

const str = v => (typeof v === "string" ? v.trim() : "");
const num = v => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function account({ id, realm, name, source, auth, file, key, readOnly, note }) {
  // The same default the provider uses (domainOf): the API host, not the
  // marketing site, so a request looks like WorkBuddy's own client's.
  const domain = str(auth.domain) || new URL(REALMS[realm].endpoint).host;
  return {
    id, realm, name: name || auth.uid || id, source, file, key: key || "",
    readOnly: !!readOnly,
    note: note || "",
    auth: {
      access: str(auth.access),
      refresh: str(auth.refresh),
      expires: num(auth.expires),
      refreshExpiresAt: num(auth.refreshExpiresAt),
      tokenType: str(auth.tokenType) || "Bearer",
      uid: str(auth.uid),
      domain,
      enterpriseId: str(auth.enterpriseId),
      ...(auth.extra || {})
    }
  };
}

// ---- Magpie -------------------------------------------------------------------

export function magpieAccounts(dir = magpieDir) {
  const file = join(dir, "plugin-auth.json");
  // Magpie's file can be mid-write or hand-edited: a bad read is "no accounts"
  // here, never an exception that takes the whole board down with it.
  let saved = {};
  try { saved = existsSync(file) ? readJSON(file) : {}; }
  catch (e) { console.error("[workbuddy-pro] plugin-auth.json 读取失败:", e.message); return []; }
  const out = [];
  for (const [key, auth] of Object.entries(saved)) {
    const provider = key.split("#")[0];
    if (provider !== "workbuddy" && provider !== "workbuddy-ai") continue;
    if (!auth || (auth.type !== "oauth" && auth.type !== "api")) continue;
    const realm = provider === "workbuddy" ? "cn" : "ai";
    // Magpie records a desktop sign-in as a marker with no token; the token is
    // read from the app's own file at request time. This plugin cannot do that
    // (it is not Magpie's loader), so such a row is left out instead of being
    // painted as a broken account.
    if (auth.source === "desktop" && !auth.access) continue;
    if (auth.type === "api") {
      // A key is a session whose access token is the key and whose uid is
      // "anonymous_" plus the key's last eight characters, as WorkBuddy's own CLI
      // sends one. Nothing renews it.
      const apiKey = str(auth.key);
      if (!apiKey) continue;
      out.push(account({
        id: `magpie:${key}`, realm, name: str(auth.accountId) || "API key", source: "magpie",
        file, key, readOnly: true, note: "API key",
        auth: { access: apiKey, uid: str(auth.uid) || `anonymous_${apiKey.slice(-8)}`, enterpriseId: "", domain: "" }
      }));
      continue;
    }
    if (!auth.access && auth.source !== "desktop") continue;
    const desktop = auth.source === "desktop";
    out.push(account({
      id: `magpie:${key}`, realm, name: str(auth.accountId), source: "magpie", file, key,
      readOnly: desktop,
      note: desktop ? "桌面登录态" : "",
      auth: {
        access: auth.access, refresh: auth.refresh, expires: auth.expires, refreshExpiresAt: auth.refreshExpiresAt,
        tokenType: auth.tokenType, uid: auth.uid, domain: auth.domain, enterpriseId: auth.enterpriseId
      }
    }));
  }
  return out;
}

// ---- DeepSeek Harness ---------------------------------------------------------

// The YAML is a flat `refs:` map of single-quoted JSON strings; a long value
// wraps onto indented continuation lines, which are folded back with a space.
export function parseDshCredentials(text) {
  const refs = {};
  const lines = String(text || "").split(/\r?\n/);
  let inRefs = false, current = "", buffer = [];
  const flush = () => {
    if (!current) return;
    let value = buffer.join(" ");
    // A single-quoted YAML scalar may span lines (the break folds to a space)
    // and escapes a quote by doubling it.
    if (value.startsWith("'")) value = value.slice(1);
    if (value.endsWith("'")) value = value.slice(0, -1);
    refs[current] = value.replace(/''/g, "'");
    current = ""; buffer = [];
  };
  for (const line of lines) {
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue; }
    if (!inRefs) continue;
    if (/^\S/.test(line)) { flush(); break; }
    const start = line.match(/^  ([A-Za-z0-9_]+):\s*(.*)$/);
    if (start) { flush(); current = start[1]; buffer = [start[2]]; continue; }
    if (/^    \S/.test(line) && current) buffer.push(line.trim());
  }
  flush();
  return refs;
}

function dshAccount(key, raw, realm) {
  let value;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const access = str(value.access_token);
  if (!access) return null;
  return account({
    id: `dsh:${key}`, realm, name: str(value.nickname) || str(value.user_id), source: "dsh", file: dshFile, key,
    readOnly: true, note: "DeepSeek Harness",
    auth: {
      access, refresh: value.refresh_token, expires: value.expires_at, refreshExpiresAt: value.refresh_expires_at,
      tokenType: value.token_type, uid: value.user_id, domain: value.domain, enterpriseId: value.enterprise_id
    }
  });
}

export function dshAccounts(file = dshFile) {
  if (!existsSync(file)) return [];
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  const refs = parseDshCredentials(text);
  const out = [];
  for (const [key, raw] of Object.entries(refs)) {
    const realm = key.startsWith("BUDDY_ACCOUNT_") ? "cn" : key.startsWith("WORKBUDDY_ACCOUNT_") ? "ai" : "";
    if (!realm) continue;
    const got = dshAccount(key, raw, realm);
    if (got) out.push(got);
  }
  return out;
}

// ---- the desktop app ----------------------------------------------------------

export function desktopFile(kind = "cn") {
  const home = homedir();
  const base = process.platform === "darwin" ? join(home, "Library", "Application Support", "CodeBuddyExtension")
    : process.platform === "win32" ? join(home, "AppData", "Local", "CodeBuddyExtension")
      : join(home, ".local", "share", "CodeBuddyExtension");
  return join(base, "Data", "Public", "auth", (kind === "ai" ? "workbuddy-desktop-ai" : "workbuddy-desktop") + ".info");
}

export function desktopAccounts() {
  const out = [];
  for (const [kind, realm] of [["cn", "cn"], ["ai", "ai"]]) {
    const file = desktopFile(kind);
    if (!existsSync(file)) continue;
    let saved;
    try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
    const t = saved?.auth ?? {}, who = saved?.account ?? {};
    // 5.6+ seals tokens at rest; only the app opens them.
    if (t.accessToken?.$wbEncrypted || t.refreshToken?.$wbEncrypted) continue;
    if (typeof t.accessToken !== "string" || !t.accessToken || !who.uid) continue;
    const now = Date.now();
    out.push(account({
      id: `desktop:${kind}:${who.uid}`, realm, name: who.nickname || who.phoneNumber || who.uid, source: "desktop",
      file, key: "", readOnly: true, note: "WorkBuddy 桌面版",
      auth: {
        access: t.accessToken, refresh: t.refreshToken,
        expires: num(t.expiresAt) || (num(t.expiresIn) ? now + num(t.expiresIn) * 1000 : 0),
        refreshExpiresAt: num(t.refreshExpiresAt) || (num(t.refreshExpiresIn) ? now + num(t.refreshExpiresIn) * 1000 : 0),
        tokenType: t.tokenType, uid: who.uid, domain: t.domain, enterpriseId: who.enterpriseId
      }
    }));
  }
  return out;
}

// ---- this plugin's own store (imported sign-ins) ------------------------------

// Sign-ins the user imported from another tool's export. They live in this
// plugin's data directory (0600), which is also where their renewals are
// written back — imported rows are this plugin's to keep, unlike the readers
// above.
export function ownAccounts(file) {
  let store;
  try { store = ownReadStore(file); }
  catch (e) { console.error("[workbuddy-pro] accounts.json:", e.message); return []; }
  return store.accounts.map(row => ownFromStored(row, { file })).filter(Boolean);
}

// A renewal write-back for whatever kind of account was renewed: Magpie's rows
// go through Magpie's lock and backup file, imported rows through the own store.
export function saveAuth(account, next, expectedRefresh) {
  if (account.source === "own") return ownWriteBack(account, next, expectedRefresh);
  return saveMagpieAuth(account, next, expectedRefresh);
}

export { importRows };

export async function removeImported(id) {
  // id is `own:<realm>:<uid>` — the row the board showed.
  const m = String(id || "").match(/^own:(ai|cn):(.+)$/);
  if (!m) throw new Error("只能移除导入的账号；Magpie 的登录请在 Magpie 里退出");
  return ownRemove(m[1], m[2]);
}

// ---- the list the rest of the plugin works on ---------------------------------

// One account per realm+uid. Several sources can carry the same person (Magpie's
// sign-in, DeepSeek Harness's copies, the desktop app's); the entry kept is the
// one whose sign-in looks the freshest — a renewable Magpie sign-in first, then
// the latest expiry — and the rest are kept as alternates, so a token the vendor
// has already revoked falls back to another stored copy instead of blanking the
// account. A uid can be read off the access token when the JSON never named one.
export function listAccounts(config) {
  // Magpie owns the sign-ins: its provider lists them, renews them and hands
  // them to agents. This plugin reads them, and reads nothing else unless the
  // user turns another source on.
  const sources = { magpie: true, dsh: false, desktop: false, ...(config.sources || {}) };
  const all = [
    ...(sources.magpie ? magpieAccounts(config.magpieDir || magpieDir) : []),
    ...ownAccounts(),
    ...(sources.dsh ? dshAccounts() : []),
    ...(sources.desktop ? desktopAccounts() : [])
  ];
  const order = { own: 0, magpie: 1, dsh: 2, desktop: 3 };
  for (const a of all) if (!a.auth.uid) a.auth.uid = uidFromToken(a.auth.access);
  // An account whose uid can't be read at all can't be addressed safely: it is
  // listed (so the source is visible) but never grouped with or used as another.
  for (const a of all) if (!a.auth.uid) a.auth.uid = `unknown:${a.id}`;
  const groups = new Map();
  for (const a of all) {
    const key = `${a.realm}:${a.auth.uid}`;
    const group = groups.get(key) || [];
    group.push(a);
    groups.set(key, group);
  }
  // A copy that can renew outranks one that cannot: Magpie's own sign-in, then
  // any other stored sign-in that still carries a refresh token, then a bare
  // access token (an import, or a desktop session about to lapse). Among equals
  // the later expiry wins.
  const rank = a => [
    // A renewable browser sign-in wins; then any other renewable one; then a
    // bare access token.
    a.source === "magpie" && !a.readOnly && a.auth.refresh ? 0 : a.auth.refresh ? 1 : 2,
    order[a.source] ?? 9,
    -(a.auth.expires || 0)
  ];
  const list = [...groups.values()].map(group => {
    group.sort((x, y) => {
      const [xr, xs, xe] = rank(x), [yr, ys, ye] = rank(y);
      return xr - yr || xs - ys || xe - ye;
    });
    // A copy is only ever read as a fallback: rotating its refresh token would
    // spend a sign-in the row doesn't show, and write it under another key.
    return { ...group[0], alternates: group.slice(1).map(a => ({ ...a, readOnly: true })) };
  });
  return list.map(a => ({
    ...a,
    enabled: !config.disabledAccounts?.includes(a.id),
    enterprise: !!a.auth.enterpriseId,
    // Renewal: a Magpie sign-in is renewed by Magpie itself; an imported row is
    // renewed here and written back to this plugin's own store. A read-only
    // source (dsh, desktop, an API key) is never renewed.
    renewable: !!a.auth.refresh && !a.readOnly
      && (a.source === "own" || (a.source === "magpie" && config.renew?.magpie !== false)),
    expired: !!a.auth.expires && a.auth.expires <= Date.now(),
    copies: a.alternates.length
  }));
}

// The `sub` claim is the WorkBuddy uid for both builds; it is only read, never
// trusted for anything but grouping copies of one sign-in.
export function uidFromToken(token) {
  const part = String(token || "").split(".")[1];
  if (!part) return "";
  try {
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return str(claims.sub) || str(claims.user_id) || str(claims.uid);
  } catch { return ""; }
}

export function publicAccount(a) {
  return {
    id: a.id, name: a.name, realm: a.realm, source: a.source, enabled: a.enabled, enterprise: a.enterprise,
    expires: a.auth.expires, renewable: a.renewable, expired: a.expired, readOnly: a.readOnly, note: a.note
  };
}

// ---- writing a renewal back ---------------------------------------------------

// Only a Magpie browser sign-in is renewed in place, and only through Magpie's
// own lock file and `.bak` copy, so its gateway and CLI never read a half-written
// file and can roll back the way they expect.
export async function saveMagpieAuth(account, next, expectedRefresh = account.auth.refresh) {
  if (account.source !== "magpie" || account.readOnly) throw new Error("这个账号的登录态不由本插件写回");
  const file = account.file || join(magpieDir, "plugin-auth.json");
  await withLock(file + ".lock", 10_000, async () => {
    const current = existsSync(file) ? readJSON(file) : {};
    const key = account.key || basename(account.id.replace(/^magpie:/, ""));
    if (!current[key]) throw Object.assign(new Error("账号已从 Magpie 移除，未写回新令牌"), { conflict: true });
    if (str(current[key].refresh) !== str(expectedRefresh)) throw Object.assign(new Error("账号在续期期间被修改，未写回新令牌"), { conflict: true });
    writeJSON(file + ".bak", current);
    current[key] = {
      ...current[key],
      access: next.access, refresh: next.refresh, expires: next.expires,
      refreshExpiresAt: next.refreshExpiresAt, tokenType: next.tokenType, domain: next.domain
    };
    writeJSON(file, current);
  });
}

