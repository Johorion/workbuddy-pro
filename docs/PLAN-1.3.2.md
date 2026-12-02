# 1.3.2：渲染实测暴露的缺陷 + 账号级刷新 + 官方底部提示

这一轮不是设计，是**把页面真的渲染出来看**。用本地 staging（`_magpie/bridge.js` 桩）
+ Chrome headless 出图，逐屏对照，才看见下面这些单测永远抓不到的问题。

## 1. 修掉的真缺陷

### P0 账号行的三个开关点了没反应（用户手动实测）

两个原因叠在一起：

1. 账号行是 `<button>`，里面又放了「停用 / 移除」`<button>` —— 按钮里嵌按钮是非法 HTML，
   解析器会把内层挪出去。
2. 内层按钮挂了 `onclick = event => event.stopPropagation()`，而页面是在 `#board` 上做
   事件委托的。冒泡被截断，委托监听器永远收不到点击 → **请求根本没发出**。

修法：

- 行改成 `<div class="wb-row" role="button" tabindex="0">`，键盘 Enter/Space 仍可开合；
- 去掉内层按钮的 `stopPropagation`；行自己的 `onclick` 用
  `if (!event.target.closest(".wb-acts")) toggleRow()` 判断，按钮点击不会误展开面板。

浏览器实测（桩化 bridge + `confirm` 覆盖）：

```
buttons=停用/移除/刷状态
rowTag=DIV nestedButtons=3
requests=[{"a":"disable","acc":"magpie:workbuddy-ai"},
          {"a":"logout","r":"ai"},
          {"a":"refresh-account","acc":"magpie:workbuddy-ai"}]
rowOpen=null           ← 点按钮没有误展开行
```

真机（`POST /api/page`）：`disable` → `config.disabledAccounts` 写入、`status` 里该账号
`enabled:false`；`enable` → 复原。

### P0 账号行按钮被挤成竖排（"停用" 一个字一行）

`wb-glance` 列固定 104px，却同时装圆环 30px + 火花线 58px + 两个按钮。按钮被压到 30px 宽，
中文逐字换行。

修法：按钮拆到独立的 `.wb-acts` 列（`auto` 宽、`justify-self:end`），`.wb-toggle` 加
`white-space:nowrap`；窄屏（≤760px）改成三行网格，按钮单独占第一行右侧。

### P1 状态胶囊被拉成整行色块

`.wb-who` 是 column flex，默认 `align-items: stretch`，于是「已被限制」「等级记录」被拉满整列。
改为 `align-items: flex-start`，`strong` 用 `max-width:100%` 保持省略号。

### P1 首个账号在首次渲染时自动展开（违反"禁止自动展开"）

`board.js` 里残留 `if (!seeded) { seeded = true; expanded.add(first.id) }`。删掉，
并加断言：`expanded.add(` 在整个 `board.js` 里只能出现一次（就是点击处理里那次）。

### P1 失败作业的一行摘要是别人的成功日志

`jobView.last` 取的是 `logs.at(-1).message`，那是**最后一个跑完的账号**的日志。于是出现
"有失败" 旁边挂着 "签到：今天已签到（+100）" 的自相矛盾。

改为取最后一条失败结果的 `error`：

```js
const lastBad = (j.results || []).filter(r => !r.ok).at(-1);
last: lastBad?.error ? String(lastBad.error).slice(0, 400) : j.logs?.at(-1)?.message || ""
```

真机验证：所有 `failed` 作业现在摘要都是 `/activity/...: HTTP 401，登录已失效`。

### P1 结果折叠直接吐原始 JSON

`{"skipped":true,"reason":"ai"}` 对读者没有任何信息量。新增 `summarize()` 把它译成
`跳过 是 · 原因 国际版没有这项`，原始对象收进二级折叠「原始数据」。

### P1 「定时与设置」表单完全没有样式

整个 `.settings` / `#config-form` / `.fields` / `label` / `input` 在所有样式表里**一条规则都没有**，
全靠浏览器默认，标签和输入框连成一行（"每日签到08:50"）。补全样式：卡片、折叠头、
`auto-fit` 网格字段、竖排 label + 输入框、复选框横排。

## 2. 账号级刷新（用户要求）

之前只有页面级的「刷新」。现在每个账号行多一个 **「刷状态」**：

- 页面 `pageRequest({action:"refresh-account", account:id})`；
- 服务 `runner.refreshOne(id)`：**只重读这一行**，其余行原样保留（对象不变），
  不走 `refreshBoard` 的 5 秒/有效期短路；
- 未知 id 在写答复前就抛错（不会出现"已交给后台服务"却没做事）；
- 每行显示 **「读取于 HH:MM」**（`row.seen`），所以刷新有可见结果；
- 探针仍受 `MIN_PROBE_GAP_MS`（3 分钟）约束 —— 健康结论可以比读取时间旧，这是刻意的：
  一次探针是真实的一次 1-token 对话，不能被点击风暴变成对话风暴。

## 3. 底部提示（用户要求，用官方通道）

magpie 的页面桥**没有** toast API（`magpie` 只有 `theme / options / read / context /
service / onAction / onVisibility / visible`）。官方通道在插件侧：

```js
client.tui.showToast({ body: { title, message, variant } })
// magpie 把它渲染成窗口底部居中的胶囊，见 magpie 自带样式：
// body.window .foot .status{position:fixed;left:50%;bottom:18px;...border-radius:11px}
```

所以 `index.mjs` 的 `forward()` 现在：

1. 收到页面请求后调 `/api/page`，拿到服务端答复（`ok` / `error`）；
2. 用 `client.tui.showToast` 报结果 —— 成功 `variant:"success"`，失败 `"error"`；
3. 页面自己也有一条同款提示（`.note` 固定底部居中、胶囊、4 秒/12 秒消失），
   文案从"已交给后台服务"改成 **"已生效"**（失败显示真实错误）。

两处都有是因为：页面在 magpie 窗口里能看到自己的 `.note`，而 toast 在插件重载时也能到人眼前。

## 4. 参考三份成品的账号监控机制

读了 `workbuddy2api-panel-main`（Go）、`WorkDaddy-main`、`deepseek-harness-codearts-master`
的账号管理/监控实现，按它们的结论改了三处：

### 4.1 探针节奏要收紧（改了）

Go 面板的 `accountProbeBan`（`internal/panel/panel.go:1601-1621`）明确写了一句话：
**不用 chat 探活** —— "那会占在途、记连败、可能被计入风控"。它改用余额查询，并注明
"11140 会在这里原样返回"。harness 的 chat 探针只在人工点击时才发（`account-probe.ts`
里 `grep -c setInterval` 为 0）。

我实测了"11140 会在余额查询原样返回"这条：**在本机不成立**。被限制的国际版账号，
`/v2/billing/meter/get-user-resource` 返回 200，只有真实对话返回 403/11140。所以
chat 探针不能去掉（去掉就看不见封禁），但节奏必须收紧：

| 常量 | 之前 | 现在 |
|---|---|---|
| `PROBE_TTL_MS`（已验证结论可信多久）| 30 分钟 | **60 分钟** |
| `SOFT_TTL_MS`（软结论多久重试）| 5 分钟 | **15 分钟** |
| `MIN_PROBE_GAP_MS`（同账号最短间隔）| 3 分钟 | **10 分钟** |

原来每账号每小时最多 12 次真实对话；现在最多 6 次，且「刷状态」按钮也受同一个下限约束。

### 4.2 401 必须用 refresh 求证（改了）

Go 面板的 `VerifySessionByRefresh`（`internal/upstream/verify.go:69-87`）指出：网关 401
的响应体是 APISIX 的 HTML 页，**"登录真的失效"与"被风控拦了一下"看起来完全一样**，
单看 401 分不出来；只有 refresh 的成功/明确拒绝才能判。harness 也把 401 列为非终态。

`probeAccount` 原来把 401 直接判 `expired`。现在：401 且账号可续期时先 `refresh(true)`，
续期成功 → `forbidden`（会话活着，只是这次被拦）；续期被明确拒绝 → `expired`；
续期本身网络失败 → `unknown`（既不能判活也不能判死）。三种情况都有测试。

### 4.3 作业结果已经是权威来源（本来就对）

Go 面板在 chat 路径直接 `Disable`（`handler.go:2377-2383`），harness 写 30 分钟
按 (账号,模型) 的冷却（`buddy-adapter.ts:1288`）。我们的对应做法是作业里遇到
11140/401/14018/429 立刻 `recordProbe`，下一次看板直接复用这条结论、不再花一次探针 ——
这条已经存在，本轮确认无误。

参考项目里其余机制（按模型的冷却、熔断加倍、连败降权、per-provider 账号池选号）属于
网关调度语义，本插件不做号池路由，不适用。

### 4.4 「刷状态」的回报照 harness 的探针结论写（改了）

`deepseek-harness` 的 `summarizeTest`（`plugin-src/client/jet-hub.js:414-419`）：

```js
if (res?.ok) return `测试通过：${model} 正常返回`;
return `测试未通过：${model} — ${reason}`;
```

一行、结论在前、原因在后，并且**把探测的模型名带出来**。按这个格式做：

- `probeAccount` 的每个返回都带 `model`（CN 是 `deepseek-v4.1-flash`，国际版是 `default-model`）；
- 新增 `probeNotice(row)` 生成那一行：
  `测试通过：deepseek-v4.1-flash 正常返回` /
  `测试未通过：default-model — 账号存在异常行为，已被限制使用`；
- `/api/page` 的 `refresh-account` 改成**等读完了再答复**（`answerRefresh` 返回 Promise，
  server 侧 `await`），所以页面与官方 toast 拿到的是真实结论，不是"已生效"占位；
- 官方 toast：通过 → `success`，未通过 → `warning`（限流/封禁都属于这一类），失败 → `error`。

真机（4.8 秒返回）：

```
{"ok":true,"notice":{"tone":"warn","text":"测试未通过：deepseek-v4.1-flash — 上游限流，稍后自动重试"}}
toast → {title:"账号状态已刷新", message:"测试未通过：default-model — 账号存在异常行为，已被限制使用", variant:"warning"}
```

## 5. 验证

| 项 | 结果 |
|---|---|
| `node --test test/*.test.mjs` | **107 pass** |
| 原生等价测试（bun） | **314 pass** |
| `lib/provider.mjs` md5 | `cb05e884f29c3cf758a4c1cca6349922`（与上游一致）|
| 真机 `disable` / `enable` | 写入并回滚成功 |
| 真机 `refresh-account` | `ok:true`，行数据保留，`seen` 更新 |
| 渲染 1280 / 500 px | 无横向溢出（`scrollWidth === clientWidth`）|
| 三视图（列表/圆环/小组件） | 均无溢出 |
| 首次加载自动展开 | 0 个（作业 100 个全折叠、提醒 3 组全折叠、账号行全折叠）|
| 真机 `logout` | cn 从 `plugin-auth.json` 与插件同时消失，国际版两人不受影响；备份恢复后 3 个账号回来 |
| 官方 toast | 通过 `success`、未通过 `warning`（附原因）、失败 `error` |
| 渲染 1280/760/500 px | 三档均无溢出 |

## 6. 收尾两处（用户实测后提出）

### 6.1 「移除」点了没反应（P0）

真因不是按钮，是 `window.confirm`：magpie 的页面跑在 sandbox iframe 里，
浏览器对话框被拒绝并**直接返回 false**，于是处理函数在发请求前就 `return` 了。
用户看到的永远是"点了没反应"。

改成页面自己的确认：底部那条提示变成「在 Magpie 里退出<版本>的登录？ +
按版本移除的说明」加两个按钮（确认移除 / 取消），30 秒不答自动取消。
`window` 弹窗完全不再使用。

浏览器实测（把 `window.confirm` 故意改成返回 false）：

```
confirmCalled=false        ← 完全没走浏览器弹窗
confirmShown=true  text=在 Magpie 里退出国际版（WorkBuddy AI）的登录？…
yesButton=true
requests=[{"a":"logout","r":"ai"}]   ← 点「确认移除」后请求正常发出
```

真机：`logout(realm:"ai")` → 两条国际版账号一起从 magpie 与插件消失、国内版保留；
已从备份恢复。

### 6.2 限流不该用红色

「被限流」是"等一下就好"，红色是"这个账号被限制/登录失效"。原来的
`--wb-warn` 是 `#b4691b`（红棕），看着仍像红。现在：

| 状态 | 颜色 | 依据 |
|---|---|---|
| `restricted` / `expired`（限制、登录失效）| `--wb-urgent` `#c0392b` 红 | 需要人处理 |
| `limited`（限流）、积分临期、需手动完成的提醒 | `--wb-warn` `#b8860b` 琥珀 | 等它自己恢复 |

作业里的失败动作也分三级：`ok`（✓ 绿）、`soft`（! 琥珀 + 「被限流，稍后自动重试」）、
`bad`（✕ 红 + 查看原因）。`jobView` 现在把 `result.limited` 传给页面（之前只存在服务端，
所以限流失败在列表里也显示成红色「有失败」）。积分条图例「橙 = 10 天内」同步改成「琥珀」。

## 7. 用户实测后的两处（第二次）

### 7.1 「刷状态」的限流提示还是红色（P1）

`probeNotice` 已经给出 `tone:"warn"`，但页面 `note(text, bad)` 只有两档：`bad` 与非 `bad`。
调用处写的是 `note(text, !done.ok || done.notice?.tone === "warn")`，于是 warn 被当成
`bad` → 走 `.note.bad` 的 `--wb-urgent` 红色。改成三档 `ok / warn / bad`：

| tone | 颜色 | 用于 |
|---|---|---|
| `ok` | 绿 `--wb-accent` | 操作生效 |
| `warn` | 琥珀 `--wb-warn` | 生效了，但账号被限流/被限制（需要等或申诉）|
| `bad` | 红 `--wb-urgent` | 没做成，附原因 |

停留时间也跟着分：ok 4 秒、warn 9 秒、bad 12 秒。截图确认「测试未通过：… — 上游限流」
显示为琥珀胶囊。

### 7.2 点一个「移除」把国际版两个账号都删了（P0）

`magpie plugin logout <provider>` 的语义就是「忘记这个 provider 的登录」，按版本整体删。
magpie 另有按账号删的接口 `client.auth.remove({path:{id}})`，但它只在**插件进程**里存在
（页面拿不到），而 `provider` 才是 `magpie plugin logout` 的参数。

改成：

1. 看板每行把账号在 magpie 文件里的槽位（`workbuddy-ai`、`workbuddy-ai#a1b2c3`）
   作为 `slot` 带给页面；
2. 页面点「移除」时把 `slot` 一并发出，确认文案变成
   「移除这个账号的登录？<名字>会从 Magpie 移除；同版本的其它账号不受影响。」；
3. `index.mjs` 的 `forward()` 在转发前先调 `client.auth.remove({path:{id:slot}})`
   删这一个账号；成功后把请求改写成 `refresh-removed`，**不再**走整版本 logout；
4. `runner` 收到 `refresh-removed` 立即把该行从看板摘掉并重读；
5. 宿主没有按账号删除接口（slot 不含 `#`，或 `auth.remove` 不存在）时，退回整版本
   退出，并在确认框里明说「这个版本下登录过的所有账号都会一起移除」。

真机：`slot=workbuddy-ai#a1b2c3` 的请求只把该 slot 交给 `auth.remove`；
`refresh-removed` 后该行立刻从看板消失，另外两个账号保留。

## 8. 移除仍然删两个：第一个账号没有 `#`（P0，第三次）

上一轮修的是"走错通道"，这一轮修的是**守卫判据**。

magpie 把 provider 的**第一个**账号存在 provider 自己的键下：

```
workbuddy-ai          ← 第一个账号，没有 #
workbuddy-ai#a1b2c3   ← 后面的账号
```

上一轮 `removeSlot()` 写的是"slot 不含 `#` 就退回整版本 CLI"，理由是
"没有 # 说明拿不到账号槽位"。这个理由本身错了 —— 不带 `#` 的槽位**正是**第一个账号。
于是点第一个账号的移除，恰好落进整版本删除分支，把两个都删了。

修法（不只是改判据，而是把危险路径整个去掉）：

1. `removeSlot()` 不再有"退回 CLI"的分支。`slot` 无论带不带 `#`，都原样交给
   `client.auth.remove({path:{id:slot}})`；没有 `slot`、或宿主没有 `auth.remove`，
   就抛错并在底部提示里说明，**不动任何账号**。
2. `runner.logout()` 整个删除 —— 它包装的就是那条按版本删除的 CLI。现在服务端
   收到任何 `logout` 一律拒绝：「只移除指定账号；整版本退出请在 Magpie 的
   Providers 里操作」。
3. 页面不再有"没有 slot 就整版本退出"的分支：没有 slot 直接报错，确认文案永远
   只承诺删这一个。

验证（真机 + 浏览器）：

```
auth.remove slots: [ 'workbuddy-ai', 'workbuddy-ai#a1b2c3', 'workbuddy' ]
```

三条槽位各自独立传给 `auth.remove`，没有任何一条走 CLI。页面实测点第一个国际版
账号：确认框「移除这个账号的登录？账号A 会从 Magpie 移除；同版本的其它账号不受
影响。」，发出 `{"a":"logout","slot":"workbuddy-ai","realm":"ai"}`。

测试新增断言：`slot.includes("#")` 不得再出现；`plugin", "logout"` 在服务里不得
再出现；无 slot 必须报错。
