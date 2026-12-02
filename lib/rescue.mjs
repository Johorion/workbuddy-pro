// Rescue: refresh a sign-in whose refresh token the vendor still honours, and
// write the new tokens into every store that must agree — Magpie's provider
// store, this plugin's own store, and another tool's credentials file when that
// is where the live token came from. No sign-in page is involved: a refresh
// token that was revoked upstream cannot be rescued this way, and the report
// says so instead of falling back to re-login.
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { dshAccounts, listAccounts, saveMagpieAuth } from "./accounts.mjs";
import { WorkBuddyClient } from "./client.mjs";
import { magpieDir, readJSON, writeJSON, withLock } from "./store.mjs";
import { mirrorOwnAuth } from "./own-accounts.mjs";

export const PROVIDER_FOR_REALM = { cn: "workbuddy", ai: "workbuddy-ai" };

const authFileOf = config => join(config.magpieDir || magpieDir, "plugin-auth.json");

// Write a refreshed sign-in into Magpie's provider store: the family entry that
// carries this uid when there is one, else the stable `provider#uid` key.
export async function saveMagpieSlot(config, realm, uid, next, { name = "" } = {}) {
  const provider = PROVIDER_FOR_REALM[realm];
  if (!provider) throw new Error(`未知版本：${realm}`);
  const file = authFileOf(config);
  await withLock(file + ".lock", 10_000, async () => {
    const all = existsSync(file) ? readJSON(file) : {};
    const key = Object.keys(all).find(k => (k === provider || k.startsWith(provider + "#")) && String(all[k]?.uid || "") === uid)
      || `${provider}#${uid}`;
    const entry = all[key] || { type: "oauth", uid, accountId: name || uid };
    all[key] = {
      ...entry,
      access: String(next.access || entry.access || ""),
      refresh: String(next.refresh || entry.refresh || ""),
      expires: Number(next.expires) || Number(entry.expires) || 0,
      refreshExpiresAt: Number(next.refreshExpiresAt) || Number(entry.refreshExpiresAt) || 0,
      tokenType: String(next.tokenType || entry.tokenType || "Bearer"),
      domain: String(next.domain || entry.domain || "")
    };
    if (existsSync(file)) writeJSON(file + ".bak", all);
    writeJSON(file, all);
  });
  return true;
}

// Rewrite one refs entry in a DeepSeek Harness credentials file, keeping every
// other entry and a .bak of the whole file. The value stays a single-quoted
// JSON string (a long line is valid YAML).
export function saveDshAuth(file, key, next) {
  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.startsWith(`  ${key}: '`) || line.startsWith(`  ${key}: "`));
  if (start < 0) throw new Error(`dsh 凭据里没有 ${key}`);
  let end = start + 1;
  while (end < lines.length && /^\s{4}\S/.test(lines[end])) end++;
  let value = lines.slice(start, end).join(" ").replace(/^[^:]*:\s*/, "");
  const quote = value.startsWith("'") ? "'" : value.startsWith('"') ? '"' : "";
  if (quote) {
    value = value.slice(1);
    if (value.endsWith(quote)) value = value.slice(0, -1);
    if (quote === "'") value = value.replace(/''/g, "'");
  }
  let old;
  try { old = JSON.parse(value); } catch { throw new Error(`dsh 凭据 ${key} 不是 JSON`); }
  const merged = {
    ...old,
    access_token: next.access,
    refresh_token: next.refresh || old.refresh_token,
    expires_at: Number(next.expires) || old.expires_at,
    refresh_expires_at: Number(next.refreshExpiresAt) || old.refresh_expires_at,
    token_type: next.tokenType || old.token_type,
    domain: next.domain || old.domain
  };
  lines.splice(start, end - start, `  ${key}: '${JSON.stringify(merged).replace(/'/g, "''")}'`);
  copyFileSync(file, file + ".bak");
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = openSync(temporary, "w", 0o600);
  try { writeSync(fd, lines.join("\n")); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, file);
  return true;
}

// Try every copy of one account — Magpie's, this plugin's, and another tool's —
// with a forced refresh; first success writes everywhere it must.
export async function rescueOne(account, config, { includeDsh = true, dshFile, fetcher, gap = 0 } = {}) {
  const copies = [account, ...(account.alternates || [])];
  if (includeDsh) {
    for (const d of dshAccounts(dshFile)) {
      if (d.realm === account.realm && d.auth.uid === account.auth.uid) copies.push(d);
    }
  }
  const tried = [];
  for (const copy of copies) {
    if (!copy.auth?.refresh) { tried.push(`${copy.source}: 没有刷新令牌`); continue; }
    const spent = copy.auth.refresh;
    const candidate = { ...copy, readOnly: false };
    const client = new WorkBuddyClient(candidate, config, { gap, fetcher, save: false });
    try {
      const changed = await client.refresh(true);
      if (!changed) { tried.push(`${copy.source}: 上游未返回新令牌`); continue; }
      const next = candidate.auth;
      const uid = copy.auth.uid;
      // Magpie's own entry keeps its key; every other source lands in the
      // family entry for this uid (created when missing) so the provider sees it.
      if (copy.source === "magpie") await saveMagpieAuth(copy, next, spent);
      else await saveMagpieSlot(config, copy.realm, uid, next, { name: copy.name });
      // The plugin's imported copy mirrors the sign-in it belongs to.
      await mirrorOwnAuth(copy.realm, uid, next);
      // Another tool's token was spent too: write the replacement back or its
      // next refresh would use a dead token.
      if (copy.source === "dsh") saveDshAuth(copy.file, copy.key, next);
      return { ok: true, realm: copy.realm, uid, source: copy.source, expires: next.expires, refreshExpiresAt: next.refreshExpiresAt || 0, tried };
    } catch (e) {
      tried.push(`${copy.source}: ${e.code || e.status || ""} ${String(e.message).slice(0, 160)}`.replace(/\s+: /, ": "));
    }
  }
  return { ok: false, realm: account.realm, uid: account.auth.uid, tried };
}

// Rescue the accounts whose access or refresh token is about to lapse (or all
// of them with force). Healthy far-future accounts are left alone: forcing a
// rotation on them buys nothing.
export async function rescueAccounts(config, opts = {}) {
  const now = Date.now();
  const near = Number(opts.nearDays ?? 7) * 86400_000;
  const refreshNear = Number(opts.refreshNearDays ?? 30) * 86400_000;
  const rows = listAccounts(config).filter(a => !opts.ids || opts.ids.includes(a.id));
  const out = [];
  for (const account of rows) {
    const due = !!opts.force || !account.auth.expires || account.auth.expires <= now + near
      || (account.auth.refreshExpiresAt && account.auth.refreshExpiresAt <= now + refreshNear);
    if (!due) {
      out.push({ id: account.id, realm: account.realm, uid: account.auth.uid, ok: true, skipped: "healthy", expires: account.auth.expires });
      continue;
    }
    out.push({ id: account.id, ...(await rescueOne(account, config, opts)) });
  }
  return out;
}
