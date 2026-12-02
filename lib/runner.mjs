import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { listAccounts, publicAccount, importRows, removeImported } from "./accounts.mjs";
import { parseImportPayload } from "./own-accounts.mjs";
import { rescueAccounts } from "./rescue.mjs";
import { calendar, dataDir, defaults, initialize, readJSON, writeJSON, withLock } from "./store.mjs";
import { WorkBuddyClient } from "./client.mjs";
import { actions, perform } from "./engine.mjs";
import { collect, lastProbe, recordProbe, setProbeAlias, writePage } from "./board.mjs";
import { probeNotice } from "./status.mjs";
import { validateConfig } from "./server.mjs";

// A LaunchAgent's PATH is only the system's, so the usual install places
// (Magpie's own ~/.local/bin link, Homebrew, the app) are looked in too.
// The hosts this plugin must reach directly (the host's proxy may not forward
// them). Kept here so the child process and the logout command share one list.
export const VENDOR_NO_PROXY = "copilot.tencent.com,www.workbuddy.cn,www.codebuddy.cn,www.workbuddy.ai,localhost,127.0.0.1";

export function magpieBin(env = process.env) {
  const places = [env.WORKBUDDY_PRO_MAGPIE_BIN, ...(env.PATH || "").split(delimiter).filter(Boolean).map(d => join(d, "magpie")),
    join(homedir(), ".local", "bin", "magpie"), "/opt/homebrew/bin/magpie", "/usr/local/bin/magpie", "/Applications/magpie.app/Contents/MacOS/magpie"];
  return places.find(f => f && existsSync(f)) || "";
}

export const PACKAGE_NAME = "workbuddy-pro";

// A result's detail for the page: enough to see what happened, not the whole
// upstream task table.
function summaryOf(data) {
  if (data === null || typeof data !== "object") return data;
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (Array.isArray(v)) out[k] = v.length > 8 ? `[${v.length} 项]` : v;
    else if (v && typeof v === "object") out[k] = "{…}";
    else out[k] = v;
  }
  return out;
}

export class Runner {
  constructor(dir, clientOptions = {}, { pageFile } = {}) {
    initialize(dir);
    this.dir = dir;
    this.clientOptions = clientOptions;
    this.pageFile = pageFile;
    this.board = { at: 0, accounts: [] };
    this.usedCopies = new Map();
    // An import's staged rows live here, in memory only: the payload carries
    // credentials, and they belong in the account store or nowhere on disk. A
    // service restart drops the staging, and the page says so.
    this.imports = new Map();
    this.boardStale = true;
    this.state = readJSON(join(dir, "state.json"));
    this.controllers = new Map();
    for (const job of this.state.jobs) if (["running", "queued"].includes(job.status)) {
      job.status = "interrupted";
      job.finished = new Date().toISOString();
      job.logs.push({ at: job.finished, message: "服务重启中断了执行；定时任务会在重试窗口补跑" });
    }
    this.save();
  }
  // A missing or unreadable config falls back to the defaults instead of
  // throwing: save()/tick() run from timers and from job callbacks, and an
  // exception there would take the whole service (and every running job) down
  // for a file a user can rewrite by hand.
  config() {
    try { return readJSON(join(this.dir, "config.json")); }
    catch (e) {
      if (e.code !== "ENOENT") console.error("[workbuddy-pro] config.json:", e.message);
      return { ...defaults };
    }
  }
  saveSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; try { this.save(); } catch (e) { console.error("[workbuddy-pro] 状态未写出:", e.message); } }, 1000);
    this.saveTimer.unref?.();
  }
  save() {
    // Keep a week of deduplication whether or not a schedule ever runs: a
    // hand-run-only install must not grow state.json forever.
    const { day } = calendar(new Date(), this.config().timezone || "Asia/Shanghai");
    const cutoff = calendar(new Date(Date.parse(`${day}T00:00:00+08:00`) - 7 * 86400_000), this.config().timezone || "Asia/Shanghai").day;
    for (const k of Object.keys(this.state.slots || {})) if (k.slice(0, 10) < cutoff) delete this.state.slots[k];
    for (const k of Object.keys(this.state.reports || {})) if (k.slice(-10) < cutoff && k.length >= 10) delete this.state.reports[k];
    // A makeup is remembered by the day it covers: keep the current month's,
    // since that is the only month a makeup can target.
    const monthStart = cutoff.slice(0, 8) + "01";
    for (const date of Object.keys(this.state.makeups || {})) if (date < monthStart) delete this.state.makeups[date];
    // A removed account's daily marks say nothing about the accounts that exist.
    const ids = new Set(this.list().map(a => a.id));
    for (const key of Object.keys(this.state.daily || {})) {
      const id = key.includes(":") ? key.slice(0, key.lastIndexOf(":")) : "";
      if (id && !ids.has(id) && ![...ids].some(x => key.startsWith(x + ":"))) delete this.state.daily[key];
    }
    writeJSON(join(this.dir, "state.json"), this.state);
  }
  list() { return listAccounts(this.config()); }
  jobView(limit = 20) {
    return this.state.jobs.slice(0, limit).map(j => {
      // The row's one-line summary: a failed job must show the failure, not
      // whatever the last account happened to log successfully afterwards.
      const lastBad = (j.results || []).filter(r => !r.ok).at(-1);
      return {
        id: j.id, actions: j.actions, status: j.status, trigger: j.trigger,
        created: j.created, finished: j.finished,
        last: lastBad?.error ? String(lastBad.error).slice(0, 400) : j.logs?.at(-1)?.message || "",
        accounts: j.accounts,
        results: (j.results || []).slice(-50).map(r => ({
          account: r.account, action: r.action, ok: r.ok,
          // A throttle is not a failure the person has to act on: the page
          // paints it amber and the row keeps "will retry", not "failed".
          ...(r.limited ? { limited: true } : {}),
          ...(r.error ? { error: String(r.error).slice(0, 800) } : {}),
          ...(r.ok && r.data !== undefined ? { data: summaryOf(r.data) } : {})
        })),
        logs: (j.logs || []).slice(-80).map(l => ({ at: l.at, account: l.account, message: String(l.message).slice(0, 400) }))
      };
    });
  }
  status() {
    // The board row is the one place a verdict lives; reading it here keeps the
    // page, the panel and the scheduler from disagreeing.
    const rows = new Map(this.board.accounts.map(row => [row.id, row]));
    return {
      config: this.config(),
      accounts: this.list().map(a => {
        const row = rows.get(a.id);
        return {
          ...publicAccount(a),
          ...(a.enabled && row?.status ? { status: row.status } : {}),
          ...(row?.used ? { usedCopy: row.used } : {})
        };
      }),
      // The panel polls this every few seconds: send the same capped view the
      // page gets, never the whole history with full error bodies.
      jobs: this.jobView(20), daily: this.state.daily, slots: this.state.slots,
      // The panel polls this to learn how a sign-in went; the link itself is
      // handed out separately.
      // Signing in is Magpie's (its provider's authorize flow opens the
      // browser); this board has no sign-in of its own to report.
    };
  }
  // Re-read one account, for the row's own refresh. Unlike the page-wide
  // refresh it skips the shared 5 s / maxAge shortcuts: the person asked about
  // this one account, so it answers about this one account. The probe's own
  // floor (MIN_PROBE_GAP_MS) still applies, so a burst of clicks spends one chat.
  async refreshOne(id) {
    const account = this.list().find(a => a.id === id);
    if (!account) throw new Error("没有这个账号");
    const config = this.config();
    const row = account.enabled
      ? await this.collectOne(account, config, true)
      : { id: account.id, name: account.name, realm: account.realm, enterprise: account.enterprise, expires: account.auth.expires, key: account.key || "", enabled: false, disabled: true, seen: Date.now(), errors: {} };
    // Replace just this row: the other accounts' figures stay as they were
    // rather than going blank while their own refresh is not asked for.
    const rest = this.board.accounts.filter(a => a.id !== id);
    this.board = { at: Date.now(), accounts: [row, ...rest] };
    this.publishQuietly();
    return row;
  }
  // One account's own refresh, answering with the verdict: the caller (the
  // page's click, or magpie's toast on its behalf) gets the same one line the
  // reference harness prints — "测试通过：<model> 正常返回" / "测试未通过 … — 原因".
  async answerRefresh(note, id) {
    this.state.pageRequest = note;
    this.save();
    try {
      const row = await this.refreshOne(id);
      const answer = { ...note, ok: true, notice: probeNotice(row) };
      this.state.pageRequest = answer;
      this.save();
      this.publish();
      return answer;
    } catch (e) {
      const answer = { ...note, ok: false, error: e.message };
      this.state.pageRequest = answer;
      this.save();
      this.publish();
      return answer;
    }
  }
  // An import arrives in batches (the page's only channel to the service is
  // options.request, which caps a request at 64 KB), each batch under its own
  // request id. Rows stage in memory — the payload carries credentials, so it
  // must not land in state.json — and the last batch commits the whole session
  // to the account store. A replayed batch is answered from what it staged
  // before, so a retried click cannot import rows twice.
  importBatch(request) {
    const id = String(request.importId || "");
    if (!/^[a-z0-9-]{4,64}$/i.test(id)) throw new Error("导入会话标识无效");
    const batch = Number(request.batch), total = Number(request.total);
    if (!Number.isInteger(batch) || !Number.isInteger(total) || batch < 0 || total < 1 || batch >= total || total > 50) {
      throw new Error("导入批次无效");
    }
    const rows = Array.isArray(request.accounts) ? request.accounts : [];
    if (!rows.length || rows.length > 32) throw new Error("一批导入的账号数无效");
    const now = Date.now();
    for (const [key, session] of this.imports) if (now - session.at > 10 * 60_000) this.imports.delete(key);
    while (this.imports.size >= 5 && !this.imports.has(id)) this.imports.delete(this.imports.keys().next().value);
    let session = this.imports.get(id);
    if (session && session.total !== total) throw new Error("导入会话的批次数与之前不一致，请重新选择文件");
    // A session that starts in the middle would commit without the batches
    // before it; the page always sends batch 0 first.
    if (!session && batch !== 0) throw new Error("导入批次无效：新的导入会话应从第 0 批开始");
    if (session?.done.has(batch)) return { ...session.answers[batch] }; // a replay: same answer, no second import
    const got = parseImportPayload(rows);
    if (!session) { session = { total, rows: [], done: new Set(), answers: {}, at: now }; this.imports.set(id, session); }
    session.at = now;
    session.rows.push(...got.rows);
    session.done.add(batch);
    const answer = {
      ok: true, batch, total, staged: got.rows.length,
      problems: got.problems.slice(0, 3), problemCount: got.problems.length
    };
    session.answers[batch] = answer;
    if (batch + 1 === total) {
      this.imports.delete(id);
      // The commit is the one awaitable part: it writes the store.
      return importRows(session.rows).then(r => ({
        ...answer, added: r.added, replaced: r.replaced, imported: session.rows.length, done: true
      }), e => ({ ...answer, ok: false, error: `写入账号库失败：${e.message}` }));
    }
    return answer;
  }
  // Rescue every account from its own refresh tokens (and another stored copy
  // when one is refused), then re-read the board so the result is what the page
  // shows. Tokens stay out of the answer: it carries counts and errors only.
  async answerRescue(note) {
    this.state.pageRequest = note;
    this.save();
    try {
      const report = await rescueAccounts(this.config(), {
        fetcher: this.clientOptions.fetcher,
        gap: this.clientOptions.gap ?? 0,
        includeDsh: this.clientOptions.rescueDsh !== false
      });
      const rescued = report.filter(r => r.ok && !r.skipped).length;
      const healthy = report.filter(r => r.skipped).length;
      const failed = report.filter(r => !r.ok);
      this.boardStale = true;
      this.refreshBoard(0, true).catch(e => console.error(e));
      this.state.pageRequest = {
        ...note, ok: true, rescued, healthy, failed: failed.length,
        detail: failed.slice(0, 5).map(r => `${r.realm}:${String(r.uid || "").slice(0, 8)} ${(r.tried || []).at(-1) || ""}`)
      };
    } catch (e) {
      this.state.pageRequest = { ...note, ok: false, error: e.message };
    }
    this.save();
    this.publish();
    return this.state.pageRequest;
  }
  async answerImport(note, request) {
    this.state.pageRequest = note;
    this.save();
    let answer;
    try {
      answer = { ...note, ...(await Promise.resolve(this.importBatch(request))) };
    } catch (e) {
      // A refused batch (bad id, out-of-order session, unreadable payload) is
      // an answer the page shows, not a rejection it has to guess at.
      answer = { ...note, ok: false, error: e.message };
    }
    if (answer.done) {
      this.boardStale = true;
      this.refreshBoard(0, false).catch(e => console.error(e));
    }
    this.state.pageRequest = answer;
    this.save();
    this.publish();
    return answer;
  }
  async answerOwnRemove(note, id) {
    this.state.pageRequest = note;
    this.save();
    try {
      const had = await removeImported(id);
      if (!had) throw new Error("没有这个导入的账号");
      this.boardStale = true;
      this.board = { ...this.board, accounts: this.board.accounts.filter(a => a.id !== id) };
      this.refreshBoard(0, true).catch(e => console.error(e));
      this.state.pageRequest = { ...note, ok: true, removed: id };
    } catch (e) {
      this.state.pageRequest = { ...note, ok: false, error: e.message };
    }
    this.save();
    this.publish();
    return this.state.pageRequest;
  }
  boardView() {
    const config = this.config();
    return {
      generated: new Date().toISOString(), at: this.board.at, refreshing: !!this.boarding, enabled: config.enabled,
      // The page's settings form edits these; without them it can only show
      // labels for controls it cannot fill. `onCheckin` is a switch the form
      // draws, so a snapshot that left it out would always paint it unchecked —
      // and the next save would write that "off" back.
      config: { timezone: config.timezone, proxy: config.proxy, schedules: config.schedules, sources: config.sources, onCheckin: config.onCheckin === true },
      schedules: config.schedules, timezone: config.timezone,
      accounts: this.board.accounts.map(a => {
        const { key, realm, ...rest } = a;
        // `slot` is the account's place in magpie's file ("workbuddy-ai",
        // "workbuddy-ai#a1b2c3"). The page needs it to remove that one account;
        // it is not a secret, only a key name.
        return { ...rest, realm, slot: key || "", checkin: a.checkin || null };
      }),
      // The sign-in URL carries an OAuth state that is still valid while the
      // browser waits; it is handed to the page only on request, never baked
      // into the snapshot file.
      request: this.state.pageRequest || null, today: this.today(config),
      // The page shows this list, so a failed job must carry what failed: the
      // per-action error and the log, not just "有失败".
      jobs: this.jobView(20)
    };
  }
  // Magpie may load the plugin from a folder other than the one this service
  // runs from (a GitHub install beside a copied install); its page reads only
  // its own folder, so the snapshot goes there too.
  // Removing a sign-in. Magpie owns the account, and its CLI (`magpie plugin
  // logout <provider>`) forgets **every** account of that provider — using it
  // for one row took two accounts with it, twice. It is gone from this plugin:
  // the only removal is magpie's per-account call
  // (`client.auth.remove({path:{id}})`, which exists only inside magpie's
  // plugin process, so index.mjs makes it), and a row that cannot be removed on
  // its own says so instead of taking the build along.
  // Whether the plugin's per-account removal actually took the account out of
  // magpie's file. A host that does not offer `auth.remove` answers a stub and
  // removes nothing, so the click would look successful while changing nothing.
  slotGone(slot) {
    if (!slot) return false;
    return !this.list().some(a => a.key === slot || a.id === slot);
  }
  // Turning one account's scheduled work on or off. The sign-in itself stays
  // Magpie's; this only decides whether this plugin runs for it.
  setAccount(id, enabled) {
    const config = this.config(), list = new Set(config.disabledAccounts || []);
    if (!this.list().some(a => a.id === id)) throw new Error("没有这个账号");
    if (enabled) list.delete(id); else list.add(id);
    writeJSON(join(this.dir, "config.json"), { ...config, disabledAccounts: [...list] });
    this.publish();
    return publicAccount(this.list().find(a => a.id === id));
  }

  // Today's slots in time order, each with the job tick() gave it, if any.
  today(config = this.config(), now = new Date()) {
    const { day, time } = calendar(now, config.timezone);
    const slots = Object.entries(config.schedules).flatMap(([kind, times]) => times.map(at => {
      const record = this.state.slots[`${day}:${kind}:${at}`], job = record && this.state.jobs.find(j => j.id === record.job);
      // The night task only counts 23:00–08:00; past that window a missed slot is gone.
      const status = job ? job.status : at > time ? "upcoming" : kind === "night" && time >= "08:00" ? "missed" : "pending";
      return { kind, at, status, attempts: record?.attempts || 0 };
    })).sort((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
    return { timezone: config.timezone, slots, next: config.enabled ? slots.find(s => s.status === "upcoming") || null : null };
  }
  publishQuietly() {
    try { this.publish(); } catch (e) { console.error("[workbuddy-pro] 快照未写出:", e.message); }
  }
  publish() {
    // One page, one snapshot: Magpie's page reads the file this service writes.
    if (this.pageFile) writePage(this.pageFile, this.boardView());
  }
  refreshBoard(maxAge = 0, fresh = false) {
    if (this.boarding) return this.boarding;
    // A refresh asked for within a few seconds of the last one is the same
    // question: answer with the board there is, so a loop of clicks cannot turn
    // into a loop of upstream calls (each account costs several requests).
    if (this.board.at && Date.now() - this.board.at < 5_000 && !this.boardStale) return Promise.resolve(this.board);
    if (!fresh && !this.boardStale && Date.now() - this.board.at < maxAge) return Promise.resolve(this.board);
    this.boardStale = false;
    const config = this.config();
    this.boarding = (async () => {
      const rows = [];
      for (const account of this.list()) {
        if (!account.enabled) { rows.push({ id: account.id, name: account.name, realm: account.realm, enterprise: account.enterprise, expires: account.auth.expires, key: account.key || "", enabled: false, disabled: true, seen: Date.now(), errors: {} }); continue; }
        rows.push(await this.collectOne(account, config, fresh));
      }
      this.board = { at: Date.now(), accounts: rows };
      return this.board;
    })().finally(() => { this.boarding = null; this.publishQuietly(); });
    this.publishQuietly();
    return this.boarding;
  }
  // One account's row. Several stored sign-ins can carry the same person, and a
  // revoked one is common (a copy in another tool that was signed in again), so
  // a 401 falls through to the next copy before the row is called failed.
  async collectOne(account, config, fresh = false) {
    const copies = [account, ...(account.alternates || [])];
    let row, used = account;
    for (const copy of copies) {
      used = copy;
      row = await collect(copy, new WorkBuddyClient(copy, config, { gap: 300, ...this.clientOptions }), config, { fresh });
      const refused = Object.entries(row.errors || {}).filter(([name]) => name !== "checkin");
      const unauthorized = refused.length > 0 && refused.every(([, message]) => /401|登录已(失效|过期)|只读来源|read-only/i.test(message));
      row = { ...row, id: account.id, name: account.name, source: account.source, key: account.key || "", copies: account.copies || 0, enabled: account.enabled !== false };
      if (!unauthorized) break;
    }
    // The status shown is the one of the copy the row was actually read from:
    // a dead first copy falling through to a live one must not paint the whole
    // account as expired. The probe is cached under that copy's own id, so the
    // engine consults the same verdict.
    if (row?.status) setProbeAlias(account.id, used.id);
    // Remember which copy actually answered, so a job runs as the live sign-in
    // rather than re-sending a dead one (the board already read from it).
    if (used.id !== account.id) this.usedCopies.set(account.id, used.id);
    else this.usedCopies.delete(account.id);
    return row;
  }
  // Magpie hands the page's last request back on every plugin restart, so
  // each request id runs once and an old one is only acknowledged. A request
  // whose answer depends on work (the per-account refresh) returns a promise:
  // its caller gets the verdict, not a placeholder that says "ok" too early.
  pageRequest(request) {
    if (!request?.id || String(request.id) === this.state.pageRequest?.id) return this.state.pageRequest;
    const note = { id: String(request.id), action: request.action, at: new Date().toISOString(), ok: false };
    let pending = null;
    try {
      if (!(Date.now() - Number(request.at) < 10 * 60_000)) throw new Error("页面请求已过期，请重新点击");
      if (request.action === "refresh") { this.boardStale = true; this.refreshBoard(0, true).catch(e => console.error(e)); }
      else if (request.action === "refresh-removed") {
        // The plugin already took this one account out of magpie's file; the
        // board must drop its row now, not after the next ten-minute read.
        this.boardStale = true;
        this.board = { ...this.board, accounts: this.board.accounts.filter(a => a.key !== request.removed) };
        this.refreshBoard(0, true).catch(e => console.error(e));
      }
      else if (request.action === "refresh-account") {
        // Checked before the answer is written: an unknown id must fail the
        // click, not be reported as "已交给后台服务" and then do nothing.
        const id = String(request.account || "");
        if (!this.list().some(a => a.id === id)) throw new Error("没有这个账号");
        pending = this.answerRefresh(note, id);
      }
      // A whole build's sign-in is never removed from here: magpie's CLI takes
      // every account of a provider, which is exactly what one row's button
      // must not do. The plugin removes one slot through magpie's own API.
      else if (request.action === "logout") throw new Error("只移除指定账号；整版本退出请在 Magpie 的 Providers 里操作");
      else if (request.action === "own-remove") {
        // An imported account is this plugin's own row: deleting it touches
        // only this plugin's store, never magpie's file.
        if (!String(request.account || "").startsWith("own:")) throw new Error("只能移除导入的账号");
        pending = this.answerOwnRemove(note, String(request.account));
      }
      else if (["pause", "resume"].includes(request.action)) writeJSON(join(this.dir, "config.json"), { ...this.config(), enabled: request.action === "resume" });
      else if (request.action === "config") this.saveConfig(request.config);
      else if (request.action === "enable" || request.action === "disable") this.setAccount(String(request.account || ""), request.action === "enable");
      else if (request.action === "import") pending = this.answerImport(note, request);
      else if (request.action === "rescue") pending = this.answerRescue(note);
      else note.job = this.submit([request.action], request.accounts, "page").id;
      if (!pending) note.ok = true;
    } catch (e) { note.error = e.message; }
    if (pending) return pending;
    this.state.pageRequest = note;
    this.save();
    this.publish();
    return note;
  }
  // A settings save from the page. Validated by the same rules the service
  // enforces on /api/config, so a bad time string cannot be written at all.
  saveConfig(value) {
    if (!value || typeof value !== "object") throw new Error("设置内容无效");
    const next = { ...this.config(), ...value };
    writeJSON(join(this.dir, "config.json"), validateConfig(next));
    this.boardStale = true;
    this.refreshBoard(0, false).catch(e => console.error(e));
    return next;
  }
  busy(ids) {
    return this.state.jobs.some(job => ["queued", "running"].includes(job.status) && job.accounts.some(a => ids.includes(a)));
  }
  submit(requestedActions, ids, trigger = "manual") {
    if (!Array.isArray(requestedActions) || !requestedActions.length || requestedActions.some(a => !actions.includes(a))) throw new Error("无效的操作");
    const list = this.list().filter(a => a.enabled);
    const selected = ids?.length ? list.filter(a => ids.includes(a.id)) : list;
    if (!selected.length || (ids?.length && selected.length !== new Set(ids).size)) throw new Error("所选账号不存在或已停用");
    if (this.busy(selected.map(a => a.id))) throw new Error("所选账号已有任务正在执行或排队");
    const job = { id: randomUUID(), actions: requestedActions, accounts: selected.map(a => a.id), trigger, status: "queued", created: new Date().toISOString(), logs: [], results: [] };
    this.state.jobs.unshift(job);
    // Keep every job still in flight, whatever the history cap.
    const live = this.state.jobs.filter(j => ["running", "queued"].includes(j.status));
    this.state.jobs = [...live, ...this.state.jobs.filter(j => !live.includes(j)).slice(0, 100)];
    this.save();
    this.run(job, selected).catch(e => {
      // A persistence/programming failure must remain visible to the process
      // supervisor; normal per-action upstream errors are recorded by run().
      console.error(e);
      process.exit(1);
    });
    return job;
  }
  async run(job, list) {
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    job.status = "running";
    job.started = new Date().toISOString();
    this.save();
    this.publishQuietly();
    for (const snapshot of list) {
      const config = this.config();
      const listed = this.list().find(a => a.id === snapshot.id);
      if (!listed) continue;
      // The live sign-in for this row: an alternate copy when the primary one
      // was refused, which is the copy the board's numbers came from.
      const usedId = this.usedCopies.get(listed.id);
      const account = usedId ? (listed.alternates || []).find(a => a.id === usedId) || listed : listed;
      const client = new WorkBuddyClient(account, config, { ...this.clientOptions, signal: controller.signal });
      const log = message => {
        job.logs.push({ at: new Date().toISOString(), account: account.id, message });
        job.logs = job.logs.slice(-500);
        // The whole state file is rewritten per save; a long run logs dozens of
        // lines a second, so keep the latest in memory and flush at most once a
        // second (and always at the end of the job).
        this.saveSoon();
      };
      const context = { account, config, state: this.state, log, checkpoint: () => this.save(), signal: controller.signal };
      for (const action of job.actions) {
        if (controller.signal.aborted) break;
        const result = { account: account.id, action, ok: false };
        try {
          const data = await perform(action, client, context);
          // An inspect answer is the whole upstream task table; the job history
          // keeps a summary so a hundred runs can't turn state.json into MBs.
          result.data = action === "inspect" && data && typeof data === "object" && Array.isArray(data.tasks)
            ? { ...data, tasks: { count: data.tasks.length } }
            : data;
          result.ok = true;
        } catch (e) {
          result.error = e.message;
          result.limited = !!e.limited;
          log(`${action} ${e.limited ? "被限流" : "失败"}：${e.message}`);
          // A refusal the vendor names is a verdict now, not in half an hour.
          if (e?.code === 11140 || /账号存在异常行为|restricted due to unusual activity/i.test(e.message || "")) recordProbe(account.id, { health: "restricted", code: 11140, message: "账号存在异常行为，已被限制使用" }, account.auth?.access);
          else if (e?.status === 401 || e?.unauthorized) recordProbe(account.id, { health: "expired", code: 401, message: "登录已失效，需要重新登录" }, account.auth?.access);
          else if (e?.code === 14018) recordProbe(account.id, { health: "exhausted", code: 14018, message: "积分不足或额度用尽" }, account.auth?.access);
          else if (e?.limited) recordProbe(account.id, { health: "limited", code: 429, message: "上游限流，稍后自动重试" }, account.auth?.access);
        }
        job.results.push(result);
        this.save();
      }
      if (controller.signal.aborted) break;
    }
    const failed = job.results.filter(r => !r.ok);
    job.status = controller.signal.aborted ? "cancelled" : !failed.length ? "succeeded" : failed.every(r => r.limited) ? "deferred" : "failed";
    job.finished = new Date().toISOString();
    this.controllers.delete(job.id);
    this.boardStale = true;
    this.save();
    this.publishQuietly();
  }
  // Nothing is in flight: safe to release the port without losing a job.
  idle() { return this.controllers.size === 0; }
  stop() {
    for (const controller of this.controllers.values()) controller.abort(new Error("服务停止"));
    this.controllers.clear();
  }
  cancel(id) {
    const controller = this.controllers.get(id);
    if (!controller) throw new Error("该执行记录未在运行");
    controller.abort(new Error("用户停止了执行"));
  }
  // The scheduled groups. Check-in is its own group so a day's claim can land
  // before the growth work that depends on today's activity.
  // The international build has no growth center and no check-in, so it is only
  // ever in `keepalive`: the other groups are the China build's work.
  static GROUPS = {
    checkin: { realm: "cn", actions: ["checkin"] },
    daily: { realm: "cn", actions: ["activity", "travel", "bonus"] },
    tasks: { realm: "cn", actions: ["tasks"] },
    night: { realm: "cn", actions: ["night"] },
    keepalive: { actions: ["keepalive"] }
  };
  tick(now = new Date()) {
    const config = this.config();
    if (!config.enabled) return;
    const { day, time } = calendar(now, config.timezone);
    for (const [kind, times] of Object.entries(config.schedules)) {
      const group = Runner.GROUPS[kind];
      if (!group) continue;
      // A restricted account is not scheduled: the work would be skipped anyway,
      // and a slot that "completed" while doing nothing reads as a healthy day.
      // `keepalive` is exempt (it only renews the sign-in, which still works).
      const ids = this.list().filter(a => a.enabled && (!group.realm || a.realm === group.realm) &&
        (kind === "keepalive" || !a.enterprise) &&
        (kind === "keepalive" || lastProbe(a.id)?.health !== "restricted")).map(a => a.id);
      if (!ids.length || this.busy(ids)) continue;
      for (const slot of times) {
        if (slot > time) continue;
        // A late wake-up at noon cannot make the 01:00 night event count.
        if (kind === "night" && time >= "08:00" && time < "23:00") continue;
        const key = `${day}:${kind}:${slot}`;
        const previous = this.state.slots[key];
        if (previous) {
          const old = this.state.jobs.find(j => j.id === previous.job);
          if (old && !["failed", "deferred", "interrupted"].includes(old.status)) continue;
          if (previous.attempts >= 3 || (old && now - new Date(old.finished) < 15 * 60_000)) continue;
        }
        const job = this.submit(group.actions, ids, `schedule:${kind}:${slot}`);
        this.state.slots[key] = { job: job.id, attempts: (previous?.attempts || 0) + 1 };
        // Retain a week of slot/event deduplication, rather than an unbounded ledger.
        const cutoff = calendar(new Date(now - 7 * 86400_000), config.timezone).day;
        for (const k of Object.keys(this.state.slots)) if (k.slice(0, 10) < cutoff) delete this.state.slots[k];
        for (const k of Object.keys(this.state.reports)) if (k.slice(-10) < cutoff) delete this.state.reports[k];
        this.save();
        break;
      }
    }
  }
}
