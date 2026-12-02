// Syncing imported sign-ins into Magpie's provider store. The board merges
// Magpie's accounts with this plugin's own store, but Magpie's Providers page
// enumerates only what is in its own plugin-auth.json — an import that stops at
// our store never becomes a provider account. This module closes that gap from
// the plugin process, where Magpie's client lives: `client.auth.set` goes
// through Magpie's own changeAuth (the same plugin-auth.json.lock our renewal
// write-back uses, atomic, followed by an auth event that refreshes Magpie's
// provider data live).
//
// Rules:
//   - add-missing: a row whose uid no entry of that provider family carries
//     becomes `provider#<uid>` — a stable, meaningful key (the family is the
//     part before `#`; the suffix itself is opaque to Magpie).
//   - rescue: an export strictly fresher than what Magpie holds (expires more
//     than five minutes later, different refresh) updates that entry's token
//     fields and nothing else — a dead Magpie copy can be brought back by
//     re-importing, a healthy renewed one is never clobbered by a stale export.
//   - never remove: once synced, the account belongs to Magpie; removing it
//     from this plugin's store leaves the provider account alone.
//   - respect removals on Magpie's side too: a synced row whose entry is gone
//     from plugin-auth.json was removed over there — the sync records that and
//     never adds it back (a re-import is what brings it back).
//   - a synced row is stamped `syncedAt` and becomes read-only here: Magpie's
//     copy is the one that rotates the refresh token from then on, and two
//     tools rotating one token sign each other out. After a removal the stamp
//     clears and this copy renews again, being the only one left.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, magpieDir, readJSON } from "./store.mjs";
import { markSynced, markUnsynced, readStore } from "./own-accounts.mjs";

export const PROVIDER_OF = { cn: "workbuddy", ai: "workbuddy-ai" };

// An export must beat Magpie's copy by this much before it may overwrite it.
const RESCUE_LEAD_MS = 5 * 60_000;

// The service pins magpieDir in config.json; the plugin process reads the same
// file so both sides look at one plugin-auth.json.
function magpieDirOf() {
  try {
    const saved = readJSON(join(dataDir, "config.json"));
    if (typeof saved?.magpieDir === "string" && saved.magpieDir.trim()) return saved.magpieDir;
  } catch {}
  return magpieDir;
}

function bodyOf(row) {
  return {
    type: "oauth",
    access: row.access,
    refresh: row.refresh || "",
    expires: Number(row.expires) || 0,
    refreshExpiresAt: Number(row.refreshExpiresAt) || 0,
    tokenType: row.tokenType || "Bearer",
    uid: row.uid,
    accountId: row.name || row.uid,
    domain: row.domain || "",
    enterpriseId: row.enterpriseId || ""
  };
}

// The entry of `provider`'s family that carries this uid, if any. A key of the
// exact `provider#uid` shape counts even when the entry names no uid.
function existingOf(all, provider, uid) {
  const exact = `${provider}#${uid}`;
  for (const [key, entry] of Object.entries(all)) {
    if (key !== provider && !key.startsWith(provider + "#")) continue;
    if (key === exact || String(entry?.uid || "") === uid) return { key, entry: entry || {} };
  }
  return null;
}

async function syncOnce(client, opts = {}) {
  const set = client?.auth?.set;
  if (typeof set !== "function") return { synced: 0, updated: 0, marked: 0, unsynced: 0, errors: [], reason: "这个 Magpie 版本没有 auth.set，无法同步导入账号" };
  const authFile = join(opts.magpieDir || magpieDirOf(), "plugin-auth.json");
  let all;
  if (!existsSync(authFile)) {
    all = {};
  } else {
    try {
      all = JSON.parse(readFileSync(authFile, "utf8"));
    } catch (e) {
      // A file this process cannot read may still hold accounts: adding rows
      // blind could overwrite one. Say so and stop.
      return { synced: 0, updated: 0, marked: 0, unsynced: 0, errors: [], reason: `plugin-auth.json 读取失败，未同步：${e.message}` };
    }
  }
  if (!all || typeof all !== "object" || Array.isArray(all)) {
    return { synced: 0, updated: 0, marked: 0, unsynced: 0, errors: [], reason: "plugin-auth.json 结构不对，未同步" };
  }
  const rows = readStore().accounts.filter(r => r && r.access && PROVIDER_OF[r.realm]);
  let synced = 0, updated = 0, marked = 0, unsynced = 0;
  const errors = [];
  for (const row of rows) {
    const provider = PROVIDER_OF[row.realm];
    try {
      const current = existingOf(all, provider, row.uid);
      if (current) {
        // A rescue must not turn an API key or a desktop marker into an oauth
        // entry, whatever the export carries.
        const rescuable = current.entry.type !== "api" && current.entry.source !== "desktop"
          && Number(row.expires) > Number(current.entry.expires || 0) + RESCUE_LEAD_MS
          && !!row.refresh && row.refresh !== current.entry.refresh;
        if (rescuable) {
          const body = {
            ...current.entry,
            access: row.access,
            refresh: row.refresh,
            expires: Number(row.expires) || 0,
            refreshExpiresAt: Number(row.refreshExpiresAt) || Number(current.entry.refreshExpiresAt) || 0,
            tokenType: row.tokenType || current.entry.tokenType || "Bearer",
            domain: row.domain || current.entry.domain || ""
          };
          await set({ path: { id: current.key }, body });
          all[current.key] = body;
          updated++;
        }
        // The account already lives in Magpie (added here, or signed in there):
        // Magpie's copy renews it, so this copy must never rotate the same token.
        if (!Number(row.syncedAt)) {
          await markSynced(row.realm, row.uid);
          marked++;
        }
        continue;
      }
      if (Number(row.syncedAt)) {
        // It was synced and is gone from Magpie's store: removed over there.
        // Respect that — and this copy renews again, being the only one left.
        await markUnsynced(row.realm, row.uid);
        unsynced++;
        continue;
      }
      if (Number(row.unsyncedAt)) continue; // removed over there; a re-import re-adds
      const body = bodyOf(row);
      await set({ path: { id: `${provider}#${row.uid}` }, body });
      all[`${provider}#${row.uid}`] = body;
      await markSynced(row.realm, row.uid);
      synced++;
    } catch (e) {
      // One row's failure must not strand the rest; the next load retries it.
      errors.push(`${provider}#${row.uid}: ${e.message}`);
    }
  }
  return { synced, updated, marked, unsynced, errors };
}

// One sync at a time: the factories and forward can fire this on the same
// load, and the second run must see the first one's writes.
let chain = Promise.resolve();

export function syncImportedAccounts(client, opts = {}) {
  const run = chain.then(() => syncOnce(client, opts), () => syncOnce(client, opts));
  chain = run.then(() => {}, () => {});
  return run;
}
