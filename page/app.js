// Magpie's page is sandboxed with no network: it reads data.js, which the
// background service rewrites, and asks for work by saving a request into
// the plugin's options (see index.mjs).
const $ = id => document.getElementById(id);
const names = {
  all: "全部执行", activity: "连登活跃", tasks: "成长任务", travel: "猫猫旅行", bonus: "连登福利",
  night: "夜猫子", keepalive: "登录续期", inspect: "查询状态", checkin: "每日签到",
  refresh: "刷新", pause: "暂停定时", resume: "开启定时", enable: "启用账号", disable: "停用账号",
  import: "导入账号", "own-remove": "移除导入账号", "refresh-account": "刷新账号状态", rescue: "本地救号"
};
const statuses = { running: "执行中", queued: "排队中", succeeded: "已完成", failed: "有失败", deferred: "稍后重试", interrupted: "中断", cancelled: "已停止" };
let pending = null;
// Which job rows the user opened (kept across repaints, and across a reload of
// the snapshot, so reading a failure does not get folded away under them).
const openedJobs = new Set();
// Which per-action folds the user opened, so a repaint keeps them open. Both
// sets are pruned to the jobs on screen: an old job's keys would otherwise
// grow without bound for as long as the page stays open.
const openedResults = new Set();
const resultKey = (jobId, r) => `${jobId}:${r.action}:${r.account}`;
const MAX_OPEN = 200;
function pruneOpened(live) {
  const ids = new Set(live.map(j => j.id));
  for (const id of openedJobs) if (!ids.has(id)) openedJobs.delete(id);
  for (const key of openedResults) if (!ids.has(key.slice(0, key.indexOf(":")))) openedResults.delete(key);
  // A page left open for days can still collect many keys inside one job list.
  for (const set of [openedJobs, openedResults]) {
    while (set.size > MAX_OPEN) set.delete(set.values().next().value);
  }
}

// What an action returned, in words. The raw object is still there, but one
// level down: `{"skipped":true,"reason":"ai"}` told nobody anything.
function summarize(data) {
  if (data === null || typeof data !== "object") return String(data ?? "");
  const parts = [];
  const pick = (key, label, fmt = v => String(v)) => { const v = data[key]; if (v === undefined || v === null || v === "" || typeof v === "object") return; parts.push(`${label} ${fmt(v)}`); };
  pick("outcome", "结果", v => ({ done: "今天已完成", claimed: "已领取", inactive: "没有活动", ineligible: "不符合条件" }[v] || String(v)));
  pick("credit", "获得", v => `${v} 积分`);
  pick("claimed", "领取", v => v === true ? "成功" : "未领取");
  pick("streak", "连登", v => `${v} 天`);
  pick("skipped", "跳过", v => v === true ? "是" : "否");
  pick("reason", "原因", v => ({ ai: "国际版没有这项", enterprise: "企业账号没有成长奖励", restricted: "账号被限制" }[v] || String(v)));
  pick("message", "说明");
  pick("renewed", "续期", v => v ? "已续期" : "无需续期");
  pick("expires", "到期", v => (Number.isFinite(v) ? new Date(v).toLocaleString() : String(v)));
  pick("checked", "检查", v => `${v} 项`);
  pick("count", "数量");
  pick("days", "天数");
  pick("draws", "抽奖", v => `${v} 次`);
  pick("manual", "需手动", v => v ? "是" : "否");
  if (!parts.length) {
    const keys = Object.keys(data);
    return keys.length ? keys.map(k => `${k}: ${typeof data[k] === "object" ? "…" : String(data[k])}`).join(" · ") : "（空结果）";
  }
  return parts.join(" · ");
}

function jobDetail(job, view) {
  const box = document.createElement("div");
  box.className = "job-detail";
  const results = job.results || [];
  if (!results.length) {
    box.append(Object.assign(document.createElement("p"), { className: "job-empty", textContent: "这个作业还没有结果（可能仍在执行或被中断）" }));
  }
  for (const r of results) {
    const fold = document.createElement("details");
    // A throttle is amber, not red: "被限流，稍后自动重试" is not something the
    // person has to act on, and red is reserved for a real refusal.
    fold.className = `jr ${r.ok ? "ok" : r.limited ? "soft" : "bad"}`;
    // Nothing opens by itself: the user opens what they came to read.
    fold.open = openedResults.has(resultKey(job.id, r));
    const head = document.createElement("summary");
    head.className = "jr-head";
    head.append(
      Object.assign(document.createElement("span"), { className: "jr-state", textContent: r.ok ? "✓" : r.limited ? "!" : "✕" }),
      Object.assign(document.createElement("span"), { className: "jr-action", textContent: names[r.action] || r.action || "—" }),
      Object.assign(document.createElement("span"), { className: "jr-account", textContent: accountName(view, r.account) }),
      Object.assign(document.createElement("span"), { className: "jr-hint", textContent: r.ok ? (r.data === undefined ? "" : "查看结果") : r.limited ? "被限流，稍后自动重试" : "查看原因" })
    );
    fold.ontoggle = () => { const k = resultKey(job.id, r); fold.open ? openedResults.add(k) : openedResults.delete(k); };
    fold.append(head);

    if (!r.ok) {
      const why = document.createElement("pre");
      why.className = "jr-error";
      why.textContent = r.error || "失败（没有错误信息）";
      fold.append(why);
    }
    if (r.data !== undefined) {
      // The sentence the person needs, then the object itself behind a fold.
      const gist = document.createElement("p");
      gist.className = "jr-gist";
      gist.textContent = summarize(r.data);
      fold.append(gist);
      if (r.data && typeof r.data === "object") {
        const raw = document.createElement("details");
        raw.className = "jr-raw";
        raw.append(Object.assign(document.createElement("summary"), { className: "jr-raw-head", textContent: "原始数据" }));
        const data = document.createElement("pre");
        data.className = "jr-data";
        data.textContent = JSON.stringify(r.data, null, 2);
        raw.append(data);
        fold.append(raw);
      }
    }
    box.append(fold);
  }
  if (job.logs?.length) {
    const logs = document.createElement("details");
    logs.className = "jr logs";
    logs.open = openedResults.has(`${job.id}:logs`);
    logs.ontoggle = () => { const k = `${job.id}:logs`; logs.open ? openedResults.add(k) : openedResults.delete(k); };
    const head = document.createElement("summary");
    head.className = "jr-head";
    head.append(
      Object.assign(document.createElement("span"), { className: "jr-state", textContent: "≡" }),
      Object.assign(document.createElement("span"), { className: "jr-action", textContent: "执行日志" }),
      Object.assign(document.createElement("span"), { className: "jr-account", textContent: `${job.logs.length} 条` })
    );
    logs.append(head);
    const pre = document.createElement("pre");
    pre.className = "jr-log";
    pre.textContent = job.logs.map(l => `${new Date(l.at).toLocaleTimeString()}  ${accountName(view, l.account)}  ${l.message}`).join("\n");
    logs.append(pre);
    box.append(logs);
  }
  return box;
}

// Recent runs: one row per job, and inside it one fold per action, then the log
// in its own fold. A failed job opens, and so does its failed action — that is
// the reason anyone scrolls here — while a healthy job costs one line.
function renderJobs(view) {
  const host = $("jobs");
  host.replaceChildren();
  const jobs = view?.jobs || [];
  if (!jobs.length) {
    host.append(Object.assign(document.createElement("p"), { className: "wb-calm", textContent: "还没有执行记录" }));
    return;
  }
  pruneOpened(jobs);
  for (const job of jobs) {
    // A job row starts folded, whatever its status: opening is the user's move.
    const details = document.createElement("details");
    details.className = `job ${job.status}`;
    details.open = openedJobs.has(job.id);
    details.ontoggle = () => { details.open ? openedJobs.add(job.id) : openedJobs.delete(job.id); };
    const summary = document.createElement("summary");
    summary.className = "job-row";
    summary.append(
      Object.assign(document.createElement("span"), { className: `job-state ${job.status}`, textContent: statuses[job.status] || job.status }),
      Object.assign(document.createElement("span"), { className: "job-actions", textContent: job.actions.map(a => names[a] || a).join(" / ") }),
      Object.assign(document.createElement("span"), { className: "job-when", textContent: WBBoard.when(Date.parse(job.created)) }),
      Object.assign(document.createElement("span"), { className: "job-last", textContent: job.last || "" })
    );
    details.append(summary, jobDetail(job, view));
    host.append(details);
  }
}

function accountName(view, id) {
  return (view?.accounts || []).find(a => a.id === id)?.name || id || "";
}
const build = globalThis.WBPRO?.build;

// The footer line: magpie draws the same pill over the window's foot for a
// plugin's own toast. The page cannot reach magpie's UI, so it keeps its own,
// with the same look and the same job — saying whether a click took effect.
// Three tones, because two made a throttle look like a refusal: "good" (the
// switch was written), "warn" (it worked, but the account is throttled or
// blocked — wait, or go appeal), "bad" (nothing happened, here is why).
let noteTimer;
function note(text, tone) {
  const box = $("note");
  box.textContent = text;
  box.className = tone ? `note ${tone}` : "note";
  box.hidden = !text;
  clearTimeout(noteTimer);
  if (text) noteTimer = setTimeout(() => { box.hidden = true; }, tone === "bad" ? 12000 : tone === "warn" ? 9000 : 4000);
}

function paint() {
  const view = globalThis.WBPRO;
  if (view?.config) fillSettings(view.config);
  const offline = !view || Date.now() - Date.parse(view.generated) > 25 * 60_000;
  $("state").textContent = !view ? "后台服务还没有写出数据：在 Magpie 里对本插件点一次「重新载入」。"
    : `${view.refreshing ? "正在刷新…" : `余额更新于 ${WBBoard.when(view.at)}`} · ${view.enabled ? "定时运行中" : "定时已暂停"}${offline ? " · 数据可能已过期，点刷新" : ""}`;
  $("schedule").dataset.action = view?.enabled ? "pause" : "resume";
  $("schedule").textContent = view?.enabled ? "暂停定时" : "开启定时";
  WBBoard.render($("board"), view);
  renderJobs(view);
  const done = view?.request;
  // A waiter is answered the moment its request id shows up in the snapshot,
  // whatever `pending` is doing — a batched import waits on each batch's own
  // answer, and the footer's line stays with the newest request only.
  if (done && waiters.has(done.id)) {
    const resolve = waiters.get(done.id);
    waiters.delete(done.id);
    resolve(done);
  }
  if (pending && done?.id === pending) {
    pending = null;
    // The snapshot's note is the service's own answer: it is what says the
    // switch was written, not that the request was merely handed over. A
    // per-account refresh carries the probe's own one-line verdict.
    const text = done.ok ? (done.notice?.text || `${names[done.action] || done.action}：已生效`) : `${names[done.action] || done.action}：${done.error}`;
    note(text, !done.ok ? "bad" : done.notice?.tone === "warn" ? "warn" : "ok");
  }
}

// The page may load only its own files, so data.js is fetched again as a script.
function reload() {
  const script = document.createElement("script");
  script.src = `data.js?t=${Date.now()}`;
  script.onload = script.onerror = () => {
    script.remove();
    // The plugin was updated while this page stayed open: load the new scripts.
    if (globalThis.WBPRO?.build && globalThis.WBPRO.build !== build) return location.reload();
    paint();
  };
  document.head.append(script);
}

// An import batch (and anything else that must know the service's answer, not
// just that the request was saved) waits here; paint() resolves it.
const waiters = new Map();

async function ask(request, message) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const options = (await magpie.options.get()) || {};
  await magpie.options.set({ ...options, request: { id, at: Date.now(), ...request } });
  pending = id;
  note(message || `${names[request.action] || request.action}：已提交，等待 Magpie 重载插件…`);
  setTimeout(reload, 2000);
  // Magpie reloads the plugin when its options change; a host that doesn't
  // would leave the button looking dead. After 25 s say where the request is.
  setTimeout(() => {
    if (pending !== id) return;
    pending = null;
    note(`${names[request.action] || request.action}：请求已保存，但 Magpie 还没有重载插件。重启 Magpie 一次即可。`, "bad");
  }, 25_000);
}

// ask(), but the promise settles with the service's answer to this request.
// The 45 s ceiling is the same wait the footer's failure line describes.
function askWait(request, message) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise(async resolve => {
    const options = (await magpie.options.get()) || {};
    await magpie.options.set({ ...options, request: { id, at: Date.now(), ...request } });
    // One reload is a guess at when the service has answered; a commit can wait
    // on the account store's lock, so keep re-reading until the answer lands
    // (or the ceiling below). paint() clears the timer through settle().
    const retry = setInterval(reload, 3000);
    const settle = answer => { clearInterval(retry); resolve(answer); };
    waiters.set(id, settle);
    note(message || `${names[request.action] || request.action}：已提交，等待 Magpie 重载插件…`);
    setTimeout(reload, 1500);
    setTimeout(() => {
      if (!waiters.has(id)) return;
      waiters.delete(id);
      settle({ id, ok: false, error: "45 秒内没有等到后台的回答" });
    }, 45_000);
  });
}

for (const button of document.querySelectorAll("[data-action]")) button.onclick = async () => {
  const action = button.dataset.action;
  button.disabled = true;
  try {
    await ask({ action, ...(button.dataset.provider ? { provider: button.dataset.provider } : {}) });
  } catch (e) { note(`提交失败：${e.message}`, "bad"); }
  finally { setTimeout(() => { button.disabled = false; }, 3000); }
};

// ---- importing an accounts file -----------------------------------------------

// The page is sandboxed without network access: the only way a file's contents
// reach the service is through options.request, which caps a request at 64 KB
// and rides a plugin reload. So a file goes in batches of ~24 KB, each with its
// own answer awaited before the next, and the service stages the rows until the
// last batch commits them to the account store.
const IMPORT_CAP = 500, IMPORT_BYTES = 2_000_000, BATCH_BYTES = 24_000;

async function importFile(file) {
  if (!file) return;
  if (file.size > IMPORT_BYTES) { note(`文件有 ${(file.size / 1e6).toFixed(1)} MB，超过 2 MB 上限；请先拆分`, "bad"); return; }
  let payload;
  try { payload = JSON.parse(await file.text()); }
  catch { return note("不是有效的 JSON 文件", "bad"); }
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.accounts) ? payload.accounts
    : payload && typeof payload === "object" ? [payload] : [];
  if (!rows.length) return note("文件里没有账号", "bad");
  if (rows.length > IMPORT_CAP) return note(`一次最多导入 ${IMPORT_CAP} 个账号，这份有 ${rows.length} 个`, "bad");
  if (rows.some(r => !r || typeof r !== "object" || Array.isArray(r))) return note("存在不是对象的条目", "bad");
  $("import").disabled = true;
  try {
    const importId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // Chunk by serialized bytes, not by character count: token lengths vary a
    // lot between exports, and a Chinese nickname is three bytes per character —
    // a code-unit budget could cross the request channel's 64 KB. The service
    // also refuses more than 32 rows in one batch, so a file of tiny entries is
    // still split.
    const bytes = text => new TextEncoder().encode(text).length;
    const chunks = [[]];
    let size = 2;
    for (const row of rows) {
      const n = bytes(JSON.stringify(row)) + 1;
      if ((size + n > BATCH_BYTES || chunks[chunks.length - 1].length >= 32) && chunks[chunks.length - 1].length) { chunks.push([]); size = 2; }
      chunks[chunks.length - 1].push(row);
      size += n;
    }
    let added = 0, replaced = 0, problems = [], staged = 0;
    for (const [batch, chunk] of chunks.entries()) {
      note(`导入中 第 ${batch + 1}/${chunks.length} 批（已暂存 ${staged} 个）…`);
      const answer = await askWait({ action: "import", importId, batch, total: chunks.length, accounts: chunk });
      if (!answer.ok) { note(`导入失败：${answer.error}`, "bad"); return; }
      staged += answer.staged || 0;
      if (answer.done) { added = answer.added; replaced = answer.replaced; problems = answer.problems || []; }
    }
    const said = `导入完成：新增 ${added}，更新 ${replaced}`;
    note(problems.length ? `${said}；跳过 ${problems.length} 条（${problems[0]}）` : said, problems.length ? "warn" : "ok");
    reload();
  } finally { $("import").disabled = false; }
}

$("import").onclick = () => $("import-file").click();
$("import-file").onchange = event => {
  const file = event.target.files?.[0];
  event.target.value = "";
  importFile(file).catch(e => { note(`导入失败：${e.message}`, "bad"); $("import").disabled = false; });
};

// A row's account switch. Rows are redrawn on every paint, so the handler is
// delegated from the board container.
$("board").addEventListener("click", async event => {
  const refreshOne = event.target.closest("[data-account-refresh]");
  if (refreshOne) {
    refreshOne.disabled = true;
    const name = accountName(globalThis.WBPRO, refreshOne.dataset.accountRefresh);
    try { await ask({ action: "refresh-account", account: refreshOne.dataset.accountRefresh }, `正在重新读取 ${name}…`); }
    catch (e) { note(`刷新失败：${e.message}`, "bad"); }
    return;
  }
  const toggle = event.target.closest("[data-account-toggle]");
  if (toggle) {
    toggle.disabled = true;
    try { await ask({ action: toggle.dataset.accountToggle, account: toggle.dataset.account }); }
    catch (e) { note(`提交失败：${e.message}`, "bad"); }
    return;
  }
  // Removing an account. It is the page's own confirm, not window.confirm: a
  // page runs sandboxed in an iframe, where the browser's dialog is refused and
  // returns false — which silently turned every "移除" click into a no-op.
  //
  // It removes exactly the row that was clicked, always. Magpie's CLI forgets a
  // whole provider, so it is never used from here: one row's button must not be
  // able to take another account with it.
  // Removing an imported account: this plugin's own row, so the deletion
  // touches only this plugin's store — Magpie's file is not involved, and the
  // wording must not claim otherwise.
  const ownOut = event.target.closest("[data-account-remove]");
  if (ownOut) {
    const id = ownOut.dataset.accountRemove;
    const name = accountName(globalThis.WBPRO, id);
    ownOut.disabled = true;
    try {
      const yes = await confirmInPage("移除这个导入的账号？", `${name} 会从本插件移除；Magpie 里登录的账号不受影响。`);
      if (!yes) { ownOut.disabled = false; note("已取消，没有移除任何账号"); return; }
      const answer = await askWait({ action: "own-remove", account: id }, `正在移除 ${name}…`);
      note(answer.ok ? `${name}：已移除` : `移除失败：${answer.error}`, answer.ok ? "ok" : "bad");
    } catch (e) { note(`移除失败：${e.message}`, "bad"); }
    return;
  }
  const logout = event.target.closest("[data-account-logout]");
  if (logout) {
    const realm = logout.dataset.accountLogout, slot = logout.dataset.accountSlot || "";
    const name = (globalThis.WBPRO?.accounts || []).find(a => a.slot === slot)?.name || "这个账号";
    logout.disabled = true;
    try {
      if (!slot) { note("这个账号没有可移除的槽位；请在 Magpie 的 Providers 里操作", "bad"); logout.disabled = false; return; }
      const yes = await confirmInPage("移除这个账号的登录？", `${name} 会从 Magpie 移除；同版本的其它账号不受影响。`);
      if (!yes) { logout.disabled = false; note("已取消，没有移除任何账号"); return; }
      await ask({ action: "logout", realm, slot }, `正在移除 ${name}…`);
    } catch (e) { note(`移除失败：${e.message}`, "bad"); }
  }
});

// A confirmation the page can actually show. window.confirm is refused inside
// magpie's sandboxed frame; this asks in the page's own footer, where the note
// already lives, and answers when the person picks.
function confirmInPage(title, detail) {
  return new Promise(resolve => {
    const box = $("note");
    box.replaceChildren();
    box.className = "note ok confirm";
    box.hidden = false;
    const text = document.createElement("span");
    text.textContent = `${title} ${detail}`;
    const yes = document.createElement("button");
    yes.type = "button"; yes.className = "wb-toggle danger"; yes.textContent = "确认移除";
    const no = document.createElement("button");
    no.type = "button"; no.className = "wb-toggle"; no.textContent = "取消";
    const done = answer => {
      box.replaceChildren();
      box.className = "note";
      box.hidden = true;
      clearTimeout(timer);
      resolve(answer);
    };
    yes.onclick = event => { event.stopPropagation(); done(true); };
    no.onclick = event => { event.stopPropagation(); done(false); };
    box.append(text, yes, no);
    // An unanswered confirmation must not pin the footer forever.
    const timer = setTimeout(() => done(false), 30_000);
  });
}

// Settings live on the page: schedules, the proxy the service uses, and which
// extra sign-in sources to read. Saving writes them through the same options
// channel the buttons use, so Magpie hands them to the service on reload.
let settingsFilled = false;
const SCHEDULE_LABELS = { checkin: "每日签到", daily: "活跃 / 旅行 / 连登福利", tasks: "成长任务", night: "夜猫子任务", keepalive: "登录续期" };
const SOURCE_LABELS = { magpie: "Magpie 登录的账号", dsh: "DeepSeek Harness 登录（可选）", desktop: "WorkBuddy 桌面版登录（可选）" };
function fillSettings(config) {
  if (!config || settingsFilled) return;
  const form = $("config-form");
  for (const [key, times] of Object.entries(config.schedules || {})) {
    const label = document.createElement("label");
    label.textContent = SCHEDULE_LABELS[key] || key;
    const input = document.createElement("input");
    input.name = `schedule-${key}`;
    input.value = (times || []).join(", ");
    input.placeholder = "HH:MM, HH:MM";
    label.append(input);
    $("schedule-fields").append(label);
  }
  form.elements.timezone.value = config.timezone || "Asia/Shanghai";
  form.elements.proxy.value = config.proxy || "";
  for (const [key, text] of Object.entries(SOURCE_LABELS)) {
    const label = document.createElement("label");
    label.className = "inline";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.name = `source-${key}`;
    box.checked = config.sources?.[key] !== false && (key === "magpie" || config.sources?.[key] === true);
    box.disabled = key === "magpie";
    label.append(box, document.createTextNode(text));
    $("sources").append(label);
  }
  // The check-in switch: the service runs a round the moment the day's check-in
  // lands, so it is a checkbox beside the sources rather than a schedule of its
  // own. Off unless the config says otherwise.
  const label = document.createElement("label");
  label.className = "inline";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.name = "onCheckin";
  box.checked = config.onCheckin === true;
  label.append(box, document.createTextNode("签到后顺带提交一轮（onCheckin）"));
  $("sources").append(label);
  settingsFilled = true;
  form.onsubmit = async event => {
    event.preventDefault();
    const config = { ...(globalThis.WBPRO?.config || {}) };
    config.schedules = config.schedules || {};
    for (const key of Object.keys(SCHEDULE_LABELS)) {
      const field = form.elements[`schedule-${key}`];
      if (!field) continue;
      config.schedules[key] = [...new Set(field.value.split(",").map(x => x.trim()).filter(Boolean))].sort();
    }
    config.timezone = form.elements.timezone.value.trim() || "Asia/Shanghai";
    config.proxy = form.elements.proxy.value.trim();
    config.sources = { magpie: true };
    for (const key of ["dsh", "desktop"]) config.sources[key] = form.elements[`source-${key}`]?.checked === true;
    config.onCheckin = form.elements.onCheckin?.checked === true;
    try {
      await ask({ action: "config", config }, "设置已保存，等待 Magpie 重载插件…");
      $("saved").textContent = "已保存";
    } catch (e) { $("saved").textContent = `保存失败：${e.message}`; }
  };
}

paint();
setInterval(reload, 15_000);
