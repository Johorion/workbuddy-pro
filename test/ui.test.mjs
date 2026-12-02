import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The plugin's only UI is Magpie's page: it reads the snapshot the service
// writes and hands its buttons to Magpie through options.

test("the page is the only UI: no local panel, no panel links", () => {
  const page = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  for (const text of [page, app, board]) assert.doesNotMatch(text, /127\.0\.0\.1:3440/);
  assert.doesNotMatch(page, /data-action="login"/, "signing in is Magpie's Providers page");
});

test("a job is one row, and inside it each action is its own fold", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  // job row -> action folds -> log fold, each a <details>
  assert.match(app, /className = `job \$\{job\.status\}`/);
  // ok / throttled / refused are three different states: a throttle is amber.
  assert.match(app, /className = `jr \$\{r\.ok \? "ok" : r\.limited \? "soft" : "bad"\}`/);
  assert.match(app, /className = "jr logs"/);
  // a failure opens, a success does not
  assert.doesNotMatch(app, /fold\.open = !r\.ok/);
  // text is never interpolated as html
  assert.doesNotMatch(app, /innerHTML|insertAdjacentHTML/);
});

test("alerts are grouped into folds with counts, not one long column", () => {
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  for (const title of ["账号状态", "积分到期", "需要你手动完成"]) assert.ok(board.includes(title), title);
  assert.match(board, /wb-agroup-head/);
  assert.match(board, /wb-badge/);
  assert.match(board, /key: "other"/, "an item no group claims is still shown");
});

test("every element the page script looks up exists in its page", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const script = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const wanted = new Set([...script.matchAll(/\$\("([^"]+)"\)/g)].map(m => m[1]));
  const missing = [...wanted].filter(id => !ids.has(id));
  assert.deepEqual(missing, [], `app.js looks up ids the page does not have: ${missing.join(", ")}`);
});

// Exercise the shipped page script with a small DOM fixture. This checks
// button/account selection and schedule editing without contacting a vendor.

test("the local service no longer offers sign-in or account store endpoints", async () => {
  const { readFileSync } = await import("node:fs");
  const server = readFileSync(new URL("../lib/server.mjs", import.meta.url), "utf8");
  for (const dead of ["/api/login", "/api/signin-url", "/api/export-accounts", "/api/import-accounts", "/api/delete-account", "/api/cancel-signin"]) {
    assert.ok(!server.includes(dead), `server still serves ${dead}`);
  }
});

test("job row classes in the script match the style sheet", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/board.css", import.meta.url), "utf8");
  // A class the script emits but the sheet never styles is how the row labels
  // ended up wrapping one character per line (no white-space rule applied).
  for (const cls of ["job-state", "job-actions", "job-when", "job-last", "jr-head", "jr-action", "jr-account", "jr-hint"]) {
    assert.ok(app.includes(cls), `script emits ${cls}`);
    assert.ok(css.includes(`.${cls}`), `sheet styles .${cls}`);
  }
});

test("the two style sheets do not fight over the job row", () => {
  const board = readFileSync(new URL("../page/board.css", import.meta.url), "utf8");
  const style = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  // style.css loads last, so any `.job` grid rule there would win over the row
  // layout in board.css — that is exactly what made the row one char per line.
  assert.doesNotMatch(style, /\.job\s*\{[^}]*grid-template-columns/, "style.css must not lay out job rows");
  assert.doesNotMatch(style, /\.job\s*\{[^}]*display:\s*grid/, "style.css must not lay out job rows");
  assert.match(board, /\.job>summary\{display:flex/);
});

test("nothing expands by itself on load", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  // A fold opens only from remembered user clicks.
  assert.match(app, /fold\.open = openedResults\.has\(resultKey\(job\.id, r\)\)/);
  assert.match(app, /details\.open = openedJobs\.has\(job\.id\)/);
  assert.doesNotMatch(app, /\.open = !r\.ok/, "a failed action must not open by itself");
  assert.doesNotMatch(app, /\.open = failed \|\|/, "a failed job must not open by itself");
  assert.match(board, /saved\.get\(ALERT_OPEN\) \|\| ""/, "no alert group opens by default");
  // The account row is a fold too: it starts closed, so nothing may pre-seed
  // the open set on the first paint.
  assert.doesNotMatch(board, /seeded/, "no first-paint seeding of the account open set");
  // The only place a row may open is the click handler.
  assert.equal((board.match(/expanded\.add\(/g) || []).length, 1, "rows open from a click, nowhere else");
});

test("an account can be removed from the page, and only that one", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  assert.match(board, /dataset\.accountLogout/, "the row offers a remove button");
  assert.match(app, /action: "logout", realm, slot/, "it asks for that one account");
  // The confirmation must promise only what actually happens.
  assert.match(app, /同版本的其它账号不受影响/);
});

// Rendering found these, not the unit tests: a row's buttons broke their labels
// in two, a pill stretched across the row, and a successful result was printed
// as raw JSON.

test("an account row keeps its buttons out of the glance cell", () => {
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/board.css", import.meta.url), "utf8");
  // Two buttons plus rings plus spark in a 104px column is what broke "停用".
  assert.match(board, /const acts = el\("span", "wb-acts"\)/, "buttons get their own cell");
  assert.doesNotMatch(board, /glance\.append\(toggle\)/, "the switch is not inside the glance cell");
  assert.match(css, /\.wb-acts\{[^}]*justify-self:end/);
  assert.match(css, /\.wb-toggle\{[^}]*white-space:nowrap/, "a label must never wrap inside its button");
});

test("each account can be re-read on its own", () => {
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const runner = readFileSync(new URL("../lib/runner.mjs", import.meta.url), "utf8");
  assert.match(board, /dataset\.accountRefresh/, "the row offers a refresh button");
  assert.match(app, /action: "refresh-account", account/, "it asks for that account only");
  // The page-wide refresh is not a per-account question: it must go through
  // refreshOne, which re-reads the row instead of waiting on the shared cache.
  assert.match(runner, /async refreshOne\(id\)/);
  assert.match(runner, /request\.action === "refresh-account"/);
  // The row says when it was last read, so the button visibly did something.
  assert.match(board, /读取于/, "the row shows when its figures were read");
  assert.match(readFileSync(new URL("../lib/board.mjs", import.meta.url), "utf8"), /seen: Date\.now\(\)/, "the reader stamps each row");
});

// The row's buttons sent nothing for a while: the row was a <button> with
// <button>s inside it (invalid HTML) and each inner button swallowed its click
// with stopPropagation, so the board's delegated listener never saw it.

test("an account row is not a button, and its buttons let the click through", () => {
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  const row = board.slice(board.indexOf("function account(a, now)"), board.indexOf("function listView"));
  assert.match(row, /row = el\("div", "wb-row"\)/, "the row must be a div: it holds buttons");
  assert.doesNotMatch(row, /row = el\("button"/, "a button cannot hold buttons");
  assert.match(row, /row\.setAttribute\("role", "button"\)/, "it keeps the button's semantics");
  assert.match(row, /row\.onkeydown/, "and keyboard activation");
  // Delegation lives on the board container, so an inner stopPropagation
  // makes every row button dead.
  assert.doesNotMatch(row, /stopPropagation/, "row buttons must reach the delegated listener");
  assert.match(row, /event\.target\.closest\("\.wb-acts"\)/, "the row opens its panel unless the click was a button");
});

test("a click reports its outcome in the page's footer line", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const style = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  // The page's own line, in three tones: a throttle must not read as a refusal.
  assert.match(app, /function note\(text, tone\)/);
  assert.match(app, /`note \$\{tone\}`/, "the tone reaches the class name");
  assert.match(style, /\.note\.warn\{color:var\(--wb-warn\)\}/, "warn is amber");
  assert.match(style, /\.note\.bad\{color:var\(--wb-urgent\)\}/, "bad is red");
  assert.match(app, /已生效/, "the line says the switch took effect, not that a request was queued");
  assert.match(style, /\.note\{position:fixed[^}]*bottom:18px/, "it floats over the page's foot, like magpie's own");
  // ...and magpie's, through the one channel a plugin has for it.
  assert.match(index, /client\?\.tui\?\.showToast/, "the plugin reports through magpie's toast");
  assert.match(index, /forward\(options, input\?\.client\)/, "and passes the client in");
});

test("a status pill hugs its text instead of stretching across the row", () => {
  const css = readFileSync(new URL("../page/board.css", import.meta.url), "utf8");
  assert.match(css, /\.wb-who\{[^}]*align-items:flex-start/, "pills size to content in the who column");
});

test("an action's result reads as a sentence, with the object one fold down", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/board.css", import.meta.url), "utf8");
  assert.match(app, /function summarize\(/, "results are summarised");
  assert.match(app, /className = "jr-gist"/, "the summary is what the fold shows");
  assert.match(app, /className = "jr-raw"/, "the raw object is behind its own fold");
  assert.ok(css.includes(".jr-gist"), "the sheet styles the summary");
  assert.ok(css.includes(".jr-raw"), "the sheet styles the raw fold");
  // A raw dump in the always-visible position is what this replaced.
  assert.doesNotMatch(app, /fold\.append\(data\);\s*\n\s*box\.append\(fold\)/);
});

test("a failed job's one-line summary is the failure, not the last log line", () => {
  const runner = readFileSync(new URL("../lib/runner.mjs", import.meta.url), "utf8");
  // The last log line belongs to whichever account ran last, so a failed job
  // could read "有失败" beside another account's "签到：今天已签到（+100）".
  assert.match(runner, /const lastBad = \(j\.results \|\| \[\]\)\.filter\(r => !r\.ok\)\.at\(-1\)/);
  assert.match(runner, /last: lastBad\?\.error/);
});

test("the settings form has a rule in the style sheets", () => {
  // Most of the form is in index.html and its labels are added by the script:
  // with no rule at all every label and input ran together on one line.
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const style = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  for (const cls of ["fields", "form-foot", "settings"]) assert.ok(html.includes(cls), `the page has .${cls}`);
  assert.match(app, /className = "inline"/, "the script wraps each source checkbox in a label");
  for (const sel of ["#config-form", ".fields", ".fields>label", ".form-foot", ".settings>summary"]) {
    assert.ok(style.includes(sel), `style.css styles ${sel}`);
  }
  // Labels stack above their input; checkboxes stay inline with theirs.
  assert.match(style, /\.fields>label\{[^}]*flex-direction:column/);
  assert.match(style, /#sources\.fields>label\{[^}]*flex-direction:row/);
});

// A page runs sandboxed in magpie's frame, where the browser's dialog is
// refused and window.confirm returns false. Using it made every "移除" click a
// silent no-op: the handler returned before it ever sent the request.
test("the remove confirmation is the page's own, not window.confirm", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const style = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  assert.doesNotMatch(app, /[^.\w]confirm\(/, "window.confirm is refused inside magpie's frame");
  assert.match(app, /function confirmInPage\(/, "the page asks in its own footer");
  assert.match(app, /await confirmInPage\(/);
  // cancelling must say so instead of looking like the button is dead
  assert.match(app, /已取消，没有移除任何账号/);
  assert.match(style, /\.note\.confirm\{/);
});

// Throttled and restricted are different things: amber means "wait", red means
// "this account is blocked".
test("a throttle is amber and only a restriction is red", () => {
  const board = readFileSync(new URL("../page/board.css", import.meta.url), "utf8");
  const js = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  const err = js.slice(js.indexOf("const healthLabels"), js.indexOf("function health(a)"));
  assert.match(err, /restricted: \["已被限制", "urgent"/, "a restriction is urgent (red)");
  assert.match(err, /limited: \["被限流", "warn"/, "a throttle is a warning (amber)");
  // the amber itself must not be a red-brown
  const warn = board.match(/--wb-warn:(#[0-9a-f]{6})/)[1];
  const [r, g, b] = [1, 3, 5].map(i => parseInt(warn.slice(i, i + 2), 16));
  assert.ok(g > r * 0.55 && b < g * 0.5, `${warn} reads as amber, not red-brown`);
  assert.match(board, /\.jr\.soft\{[^}]*wb-warn/, "a throttled row uses the amber border");
});

// `magpie plugin logout <provider>` forgets every account of that provider, so
// one row's "移除" used to take the whole build with it. magpie's per-account
// call (client.auth.remove) exists only inside the plugin process.
test("one row's remove takes that one account, never the whole build", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  const runner = readFileSync(new URL("../lib/runner.mjs", import.meta.url), "utf8");
  // the row carries the account's slot, and the page always sends it
  assert.match(board, /dataset\.accountSlot = a\.slot/);
  assert.match(app, /action: "logout", realm, slot/);
  // the plugin removes exactly that slot
  assert.match(index, /client\?\.auth\?\.remove/);
  assert.match(index, /path: \{ id: slot \}/);
  // magpie keeps the first account of a build under the provider's own id, with
  // no "#" — an earlier guard sent exactly that case down the provider-wide path
  assert.doesNotMatch(index, /slot\.includes\("#"\)/, "the first account must not be treated as a whole build");
  //...and no path may fall back to the provider-wide command from a row's click
  assert.match(index, /不支持按账号移除/, "a host without the call says so instead of removing the build");
  assert.doesNotMatch(runner, /plugin", "logout"/, "the provider-wide CLI is gone from the service");
  assert.match(runner, /request\.action === "logout"\) throw new Error\("只移除指定账号/);
  // the board drops the row without waiting for the next read
  assert.match(runner, /request\.action === "refresh-removed"/);
  assert.match(runner, /a\.key !== request\.removed/);
});

// `onCheckin` shipped read by the plugin and written by nothing: no field on
// the page, no tool argument, no line of README. The form is its entry point
// now, so the two halves of that round trip are what this pins.
test("the onCheckin switch can be turned on from the page", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  const store = readFileSync(new URL("../lib/store.mjs", import.meta.url), "utf8");
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  // A checkbox in the form's row of switches, drawn once and labelled.
  assert.match(app, /box\.name = "onCheckin"/, "the settings form draws the field");
  assert.match(app, /box\.checked = config\.onCheckin === true/, "it shows what the config says");
  assert.match(app, /document\.createTextNode\("签到后顺带提交一轮（onCheckin）"\)/, "and says what it does");
  assert.ok(html.includes('id="sources"'), "the row it is drawn into exists");
  // Saving writes it back beside the schedules and the sources, into the same
  // shallow copy, so the fields it does not own still reach the service.
  assert.match(app, /const config = \{ \.\.\.\(globalThis\.WBPRO\?\.config \|\| \{\}\) \}/);
  assert.match(app, /config\.onCheckin = form\.elements\.onCheckin\?\.checked === true/);
  // The plugin reads exactly that key, and the defaults keep it off.
  assert.match(index, /status\?\.config\?\.onCheckin !== true/);
  assert.match(store, /onCheckin: false/);
  // Editing config.json by hand is the other way in, so the README names it.
  assert.ok(readme.includes("`onCheckin`"), "the README names the switch");
  assert.match(readme, /默认关/, "and says it is off until asked for");
  assert.ok(readme.includes("config.json"), "it says where the field lives");
});

// A pool export's rows arrive as one JSON file. The page's only channel to the
// service (options.request) caps a request at 64 KB, so the file must go up in
// batches, each awaiting the service's own answer — and an imported row is
// removed from this plugin, not from Magpie's file.
test("the page imports a JSON file in batches and removes only imported rows", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const board = readFileSync(new URL("../page/board.js", import.meta.url), "utf8");
  const runner = readFileSync(new URL("../lib/runner.mjs", import.meta.url), "utf8");
  // the button and the file picker are both in the page
  assert.ok(html.includes('id="import"'), "the page offers an import button");
  assert.ok(html.includes('id="import-file"'), "and a file input");
  assert.match(html, /accept="\.json,application\/json"/, "it only offers JSON files");
  assert.match(app, /const IMPORT_CAP = 500, IMPORT_BYTES = 2_000_000, BATCH_BYTES = 24_000/);
  assert.ok(24_000 < 65536, "a batch fits the service's request cap");
  // the service also caps a batch at 32 rows, so tiny entries still get split
  assert.match(app, /chunks\[chunks\.length - 1\]\.length >= 32/);
  // and the size is UTF-8 bytes: a Chinese nickname is 3 bytes per character
  assert.match(app, /const bytes = text => new TextEncoder\(\)\.encode\(text\)\.length/);
  assert.match(app, /const n = bytes\(JSON\.stringify\(row\)\) \+ 1/);
  // each batch waits for its own answer instead of racing the reload
  assert.match(app, /action: "import", importId, batch, total: chunks\.length, accounts: chunk/);
  assert.match(app, /await askWait\(/);
  // a commit can wait on the store's lock: keep re-reading until it answers
  assert.match(app, /const retry = setInterval\(reload, 3000\)/);
  assert.match(app, /const settle = answer => \{ clearInterval\(retry\); resolve\(answer\); \}/);
  assert.match(app, /if \(answer\.done\) \{ added = answer\.added; replaced = answer\.replaced; problems = answer\.problems \|\| \[\]; \}/);
  assert.match(app, /导入完成：新增 \$\{added\}，更新 \$\{replaced\}/);
  assert.match(app, /跳过 \$\{problems\.length\} 条/, "skipped rows are reported, not silently dropped");
  // the service stages a session, refuses a session that starts mid-way, and
  // commits the last batch
  assert.match(runner, /request\.action === "import"\) pending = this\.answerImport/);
  assert.match(runner, /if \(!session && batch !== 0\) throw new Error\("导入批次无效/);
  assert.match(runner, /return importRows\(session\.rows\)/);
  // an imported row's remove button is its own action, not Magpie's
  assert.match(board, /if \(a\.source === "own"\) \{/);
  assert.match(board, /out\.dataset\.accountRemove = a\.id/);
  assert.match(app, /action: "own-remove", account: id/);
  assert.match(runner, /request\.action === "own-remove"\) \{/);
  assert.match(runner, /if \(!String\(request\.account \|\| ""\)\.startsWith\("own:"\)\)/);
  // the confirmation says what is and is not removed
  assert.match(app, /Magpie 里登录的账号不受影响/);
  // a rescue button that refreshes from local tokens instead of signing in again
  assert.match(html, /data-action="rescue"/, "the page offers a rescue button");
  assert.match(app, /rescue: "本地救号"/);
  assert.match(runner, /request\.action === "rescue"\) pending = this\.answerRescue/);
});

// Three accounts check in together, so their hooks fire together: the first
// submit wins and the runner refuses the rest with its own busy message. That
// refusal is the guard, not a fault, and it must not read as one.
test("a check-in collision is not logged as a fault", () => {
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  const runner = readFileSync(new URL("../lib/runner.mjs", import.meta.url), "utf8");
  const nudge = index.slice(index.indexOf("async function nudgeOnCheckin"), index.indexOf("function withCheckinNudge"));
  // the message is the runner's, so the two must stay in step
  assert.ok(runner.includes("所选账号已有任务正在执行或排队"), "the runner refuses a second round with this");
  assert.match(nudge, /includes\("已有任务正在执行或排队"\)/, "the known collision is recognised");
  assert.match(nudge, /console\.debug\(/, "and logged below error level");
  assert.match(nudge, /else console\.error\(/, "a real failure still is an error");
});
