import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { calendar } from "./store.mjs";
import { specs, manualTasks } from "./events.mjs";
import { UpstreamError } from "./client.mjs";
import { MIN_PROBE_GAP_MS, probeAccount, probeTtl } from "./status.mjs";

// The last probe per account, shared with the engine so a restricted account is
// not hammered with work it will refuse. A probe is a real (one-token) chat, so
// it is not sent more often than the verdict's TTL.
export const __probesForTest = new Map();
// A row may be read from an alternate copy of the same sign-in; its verdict is
// stored under the copy's id, and the row id is what the page and engine use.
const PROBE_ALIAS = new Map();
const PROBES = __probesForTest;
export function setProbeAlias(rowId, copyId) {
  if (rowId !== copyId) PROBE_ALIAS.set(rowId, copyId); else PROBE_ALIAS.delete(rowId);
}
export function lastProbe(id) {
  const hit = PROBES.get(PROBE_ALIAS.get(id) || id);
  // An expired verdict is no verdict: the account is probed again on the next
  // refresh, and work resumes without waiting for a restart.
  if (!hit || Date.now() - hit.at >= probeTtl(hit.value.health)) return null;
  return hit.value;
}
export function forgetProbe(id) {
  PROBES.delete(id);
  PROBE_ALIAS.delete(id);
}
async function probeCached(account, client, force = false) {
  const now = Date.now();
  // A sign-in that changed (re-signed in, renewed by another tool) invalidates
  // the old verdict: the same row id can now be a different session.
  const key = account.id, token = String(account.auth?.access || "").slice(-12);
  const hit = PROBES.get(key);
  // A forced probe (the user pressed refresh) still respects the floor: the
  // button is not a licence to send a chat per click.
  const fresh_enough = hit && now - hit.at < MIN_PROBE_GAP_MS;
  if (fresh_enough) return hit.value;
  if (!force && hit && hit.token === token && now - hit.at < probeTtl(hit.value.health)) return hit.value;
  const value = await probeAccount(client);
  PROBES.set(key, { at: now, value, token });
  if (PROBES.size > Math.max(64, 4 * (account.total || 8))) {
    // Evict the oldest verdict, not whatever happens to be first.
    let oldest = null;
    for (const [id, row] of PROBES) if (!oldest || row.at < oldest[1].at) oldest = [id, row];
    if (oldest) { PROBES.delete(oldest[0]); PROBE_ALIAS.delete(oldest[0]); }
  }
  return value;
}
export const __probeCachedForTest = probeCached;
// A job that meets 11140 or a 401 records it at once, so the board and the
// scheduler stop before the next TTL window.
export function recordProbe(id, value, token = "") {
  if (!value) return;
  // The verdict is tied to the sign-in it was seen with: the caller passes the
  // access token it used, so the next board refresh treats the record as fresh
  // (and still drops it the moment that sign-in changes).
  PROBES.set(id, { at: Date.now(), value, token: String(token).slice(-12) });
}

// Read-only account board: credit packages, official request usage, the
// Buddy's trip, growth tasks, energy and the login streak. Package merging and usage paging are
// adapted from zseeu1/wbkit (lib/quota.mjs, lib/usage.mjs; MIT).
const farFuture = 730 * 86400_000; // upstream uses 2049-style placeholders for "no expiry"
const round = n => Math.round(n * 100) / 100;
const beijing = text => {
  if (!String(text || "").trim()) return 0;
  const t = Date.parse(`${String(text).trim().replace(" ", "T")}+08:00`);
  return Number.isFinite(t) ? t : 0;
};

export function summarize(rows, now = Date.now()) {
  const groups = new Map();
  for (const a of rows) {
    const end = beijing(a.CycleEndTime);
    if (end && end <= now) continue;
    const name = a.PackageName || a.ProductName || "积分包";
    const g = groups.get(name) || { name, balance: 0, size: 0, expires: 0 };
    const remain = Number(a.CapacityRemain) || 0;
    g.balance += remain;
    g.size += Number(a.CapacitySize) || 0;
    // A spent row's end date says nothing about when the remaining credit lapses.
    if (remain > 0) for (const t of [end, Number(a.DeductionEndTime) || 0, beijing(a.ExpiredTime)]) if (t > 0 && t <= now + farFuture && (!g.expires || t < g.expires)) g.expires = t;
    groups.set(name, g);
  }
  const all = [...groups.values()].map(g => ({ ...g, balance: round(g.balance), size: round(g.size) }));
  const packages = all.filter(g => g.balance > 0).sort((a, b) => (a.expires || Infinity) - (b.expires || Infinity) || b.balance - a.balance);
  return { balance: round(all.reduce((s, g) => s + g.balance, 0)), size: round(all.reduce((s, g) => s + g.size, 0)), packages };
}

// An enterprise login has no packages; its credits are a monthly allowance on
// the enterprise meter, the one WorkBuddy's own usage page reads (as Magpie's
// WorkBuddy plugin does, magpie #1904). What's left lapses when it resets.
export function allowance(u) {
  const limit = Number(u?.limitNum) || 0;
  if (!(limit > 0)) return null;
  const used = Number(u.credit) || 0, left = round(Math.max(0, limit - used)), resets = beijing(u.cycleResetTime);
  return {
    balance: left, size: round(limit), used: round(used), resets,
    packages: left > 0 ? [{ name: "企业月度额度", balance: left, size: round(limit), expires: resets, resets: true }] : []
  };
}

async function balance(client, account) {
  if (account?.enterprise) {
    const got = allowance(await client.request("/billing/meter/get-enterprise-user-usage", { body: {} }));
    if (got) return got;
  }
  // The international build answers /billing/meter/get-user-resource with the
  // same { Response: { Data: { Accounts } } } envelope; a legacy host answers
  // under /v2 instead.
  let data;
  try { data = await client.request("/billing/meter/get-user-resource", { body: {} }); }
  catch (e) {
    if (!(e instanceof UpstreamError) || ![403, 404].includes(e.status)) throw e;
    data = await client.request("/v2/billing/meter/get-user-resource", { body: {}, base: client.origin });
  }
  const found = data?.Response?.Data ?? data;
  // Enterprise logins answer Accounts: null with TotalCount 0: no personal packages.
  const rows = found?.Accounts ?? (found?.TotalCount === 0 ? [] : undefined);
  if (!Array.isArray(rows)) throw new Error("积分接口缺少 Accounts 列表");
  return summarize(rows);
}

// The server returns at most 3000 rows per window and keeps the earliest,
// so a full page moves the window start to its newest row and asks again.
export async function usage(client, timezone, span = 7, now = new Date()) {
  // The billing API reads its start/end as Beijing time whatever the viewer's
  // zone is, so the window is cut in Asia/Shanghai and only the labels are
  // shown in the configured zone. Cutting in the viewer's zone would ask for
  // the wrong hours and silently drop a day's rows.
  const dates = Array.from({ length: span }, (_, i) => calendar(new Date(now - (span - 1 - i) * 86400_000), "Asia/Shanghai").day);
  const end = `${dates.at(-1)} 23:59:59`, seen = new Set(), byDay = new Map(dates.map(d => [d, { date: d, credit: 0, count: 0 }])), byModel = new Map();
  let start = `${dates[0]} 00:00:00`;
  for (let pass = 0; pass < 20; pass++) {
    const page = (await client.request("/billing/meter/get-user-request-usage", { body: { startTime: start, endTime: end, pageNum: 1, pageSize: 3000 } }))?.data;
    if (!Array.isArray(page)) throw new Error("用量接口缺少 data 列表");
    let newest = "";
    for (const r of page) {
      const time = String(r.requestTime || ""), key = `${r.requestId}@${time}`;
      if (!r.requestId || seen.has(key)) continue;
      seen.add(key);
      const credit = Number(r.credit) || 0, day = byDay.get(time.slice(0, 10)), model = byModel.get(r.model) || { model: String(r.model || "未知"), credit: 0, count: 0 };
      if (day) { day.credit += credit; day.count++; }
      model.credit += credit; model.count++;
      byModel.set(r.model, model);
      if (time > newest) newest = time;
    }
    if (page.length < 3000 || !newest) break;
    start = newest;
  }
  const days = [...byDay.values()].map(d => ({ ...d, credit: round(d.credit) }));
  return {
    days, credit: round(days.reduce((s, d) => s + d.credit, 0)), count: days.reduce((s, d) => s + d.count, 0),
    models: [...byModel.values()].sort((a, b) => b.credit - a.credit).slice(0, 4).map(m => ({ ...m, credit: round(m.credit) }))
  };
}

export async function travel(client) {
  const info = await client.request("/activity/growth/buddy/info");
  const buddy = info?.buddy && Object.keys(info.buddy).length ? info.buddy : null;
  if (!buddy) return { state: "none" };
  const s = await client.request("/activity/growth/buddy/travel/status");
  return {
    state: s.state, name: buddy.name || buddy.nickname || "", location: s.location?.name || "",
    departAt: (Number(s.depart_at) || 0) * 1000, arriveAt: (Number(s.arrive_at) || 0) * 1000,
    limitReached: !!s.daily_limit_reached, reward: Number(s.reward_credit) || 0
  };
}

async function streak(client) {
  const s = await client.request("/activity/growth/streak");
  const next = s?.redemption_status?.tiers?.find(t => t.tier === s?.streak?.next_tier);
  const heatmap = await client.request("/activity/growth/heatmap");
  return {
    days: s?.streak?.days ?? 0, makeupCards: s?.makeup_cards?.balance ?? 0, active: !!heatmap?.today?.is_active,
    nextTier: next ? { days: next.days, remaining: s.streak.next_tier_remaining ?? 0, credit: next.credit || 0, energy: next.energy || 0 } : null
  };
}

// Growth tasks as the board shows them: what waits for a claim, what the
// scheduler will finish, and what needs a person at the desktop client.
export function taskBoard(list, now = Date.now(), { level = false } = {}) {
  const live = list.filter(t => !t.valid_end || Date.parse(t.valid_end) > now);
  const status = t => t.accept_status ?? t.status;
  // The level family names its state "claimed"/"available" and carries no
  // progress; the growth family carries progress and "claimed".
  const done = t => status(t) === "completed" || (t.progress?.target > 0 && t.progress.current >= t.progress.target);
  const claimed = t => status(t) === "claimed";
  const order = { claimable: 0, auto: 1, manual: 2, locked: 3 };
  const open = live.filter(t => !claimed(t)).map(t => ({
    title: t.title || t.task_code || t.code,
    // A level-family row (the international build's whole list) is recorded by
    // the client's own use: nothing this plugin reports can move it, so it is
    // never painted as "the scheduler will finish it".
    state: level ? "manual" : done(t) ? "claimable" : t.locked === true ? "locked" : specs[t.task_code || t.code] && specs[t.task_code || t.code].kind !== "level" ? "auto" : "manual",
    note: manualTasks[t.task_code || t.code] || "", current: t.progress?.current ?? 0, target: t.progress?.target ?? 0,
    credit: Number(t.reward_credit) || 0, energy: Number(t.reward_energy) || 0, ends: t.valid_end ? Date.parse(t.valid_end) : 0
  })).sort((a, b) => order[a.state] - order[b.state] || (a.ends || Infinity) - (b.ends || Infinity));
  return { total: live.length, claimed: live.length - open.length, credit: open.reduce((s, t) => s + t.credit, 0), open };
}

async function tasks(client) {
  // The China build's growth list is the v2 one; the international build has a
  // "养虾等级" list at the v1 path whose entries are client-recorded levels
  // (status, no progress) — different data, drawn differently.
  const path = client.realm === "ai" ? "/activity/growth/tasks" : "/v2/activity/growth/tasks";
  const list = (await client.request(path))?.tasks;
  if (!Array.isArray(list)) throw new Error("成长任务接口缺少 tasks 列表");
  const board = taskBoard(list, Date.now(), { level: client.realm === "ai" });
  return client.realm === "ai" ? { ...board, level: true } : board;
}

// Energy is what the growth center's Buddy draws spend.
async function growth(client) {
  const energy = await client.request("/v2/activity/growth/energy");
  const lottery = await client.request("/activity/growth/lottery/summary");
  const buddies = (await client.request("/activity/growth/buddy/list"))?.buddies || [];
  const rarity = {};
  for (const b of buddies) rarity[b.rarity || "?"] = (rarity[b.rarity || "?"] || 0) + 1;
  return {
    energy: Number(energy?.balance) || 0, earned: Number(energy?.total_earned) || 0, spent: Number(energy?.total_consumed) || 0,
    draws: Number(lottery?.chances) || 0, buddies: buddies.length, rarity, current: buddies.filter(b => b.current_buddy).map(b => b.name)
  };
}

// Today's check-in, read live: this plugin now claims the daily credits itself
// (the provider's checkin hook stays for Magpie's own switch), so the board
// shows the account's own answer rather than Magpie's record.
export async function checkinStatus(client) {
  try {
    const s = await client.request("/v2/billing/meter/checkin-activity-status", { body: {} });
    return {
      outcome: !s?.active ? "inactive" : (s.today_checked_in ?? s.todayCheckedIn) ? "done" : "pending",
      credit: Number(s?.today_credit ?? s?.daily_credit) || 0,
      streak: Number(s?.streak_days) || 0
    };
  } catch (e) {
    if (e instanceof UpstreamError && e.code === 1001) return { outcome: "done" };
    return { outcome: "failed", message: String(e.message || e).slice(0, 160) };
  }
}

// Each part fails alone: a refused usage query still shows the balance.
export async function collect(account, client, config, { fresh = false } = {}) {
  const realm = client.realm || account.realm || "cn";
  // `seen` is when this row's figures were read, which is what the row's own
  // refresh visibly refreshes. The health verdict can be older: a probe is a
  // real one-token chat and has its own floor (MIN_PROBE_GAP_MS).
  const row = { id: account.id, name: account.name, realm, enterprise: account.enterprise, expires: account.auth.expires, source: account.source, seen: Date.now(), errors: {} };
  const parts = { status: () => probeCached(account, client, fresh), balance: () => balance(client, account), usage: () => usage(client, config.timezone) };
  if (!account.enterprise) Object.assign(parts, { tasks: () => tasks(client) });
  // The China build's alone: its daily check-in activity, the Buddy, the streak
  // and the energy/lottery centres. The international build has none of these —
  // its own plugin even ships no check-in hook for it (magpie-community/plugins
  // #47) — and its growth "tasks" are client-recorded levels that no reported
  // event moves, so calling these would only draw empty cards or lie.
  if (realm === "cn") {
    Object.assign(parts, { checkin: () => checkinStatus(client) });
    if (!account.enterprise) Object.assign(parts, { travel: () => travel(client), streak: () => streak(client), growth: () => growth(client) });
  }
  for (const [name, run] of Object.entries(parts)) {
    try { row[name] = await run(); }
    catch (e) { row.errors[name] = e.message.slice(0, 160); }
  }
  return row;
}

// Magpie's page runs sandboxed without network access; this file is all it sees.
// An open page keeps the scripts it loaded and only re-reads data.js, so the
// snapshot carries a fingerprint of the page's files: when an update changes
// them, the page reloads itself.
export function pageBuild(dir, skip) {
  const hash = createHash("sha1");
  for (const name of readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && f.name !== skip && !f.name.endsWith(".tmp")).map(f => f.name).sort()) hash.update(name).update(readFileSync(join(dir, name)));
  return hash.digest("hex").slice(0, 12);
}

export function writePage(file, view) {
  // The snapshot carries account names and balances: it is the owner's file,
  // never world-readable, and written whole or not at all.
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  view = { ...view, build: pageBuild(dirname(file), file.split(/[\\/]/).at(-1)) };
  const temporary = `${file}.${process.pid}.tmp`;
  const text = `/* WorkBuddy Pro 后台服务生成：只有余额、用量与任务状态，没有登录凭证 */\nglobalThis.WBPRO = ${JSON.stringify(view)};\n`;
  const fd = openSync(temporary, "w", 0o600);
  try { writeSync(fd, text); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(temporary, file);
}
