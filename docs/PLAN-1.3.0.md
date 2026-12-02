# 1.3.0 计划：登录回到 magpie 原生契约，UI 重做

## 0. 基线（实测）

| 项 | 实测 |
|---|---|
| magpie | 0.1.2400，插件宿主 bun 1.4.4 |
| 宿主注入的代理 | `MAGPIE_*_PROXY` + `HTTPS_PROXY` 等，指向 `127.0.0.1:<port>` |
| 该代理对本机 | 端口开，但不转发任何目标（copilot / workbuddy.ai / google 全部 `000`） |
| 在 bun 里运行时删除 `*_PROXY` | 请求成功（`401`，说明连到上游了） |
| 脚手架仓库 | `magpie-plugin-scaffold-main`，HOOKS.md 为字段级契约 |
| 现有插件 | 面板折叠挤在一起；magpie 内点「添加账号」不弹浏览器；需开本地网关 |

## 1. 四个问题的根因

### 问题 2「magpie 内不能弹浏览器」= 我违反了 magpie 的登录契约

脚手架 `HOOKS.md` 与 `README`（`#signin`）写得很清楚：登录要放在 **`auth.methods[].authorize()`**，
返回 `{ url, instructions, method: "auto", callback }`，**由 magpie 打开浏览器**，并在 `callback()`
里等服务端把令牌交回来。

我 1.2.0 做成了「自己起一个本地面板，在面板里点按钮」。所以在 magpie 窗口里点「添加账号」不会有
浏览器弹出——那只是给面板发了个请求。这是方向错误，不是 bug。

**修法**：把独立登录封装成 `auth.methods` 里的一项（两个构建各一项），
`authorize()` 向 WorkBuddy 取授权页并立刻返回 URL（不能等，会双向死锁），
`callback()` 轮询令牌；magpie 负责开浏览器、显示「正在等待登录」。

### 问题 3「本地网关太麻烦」= 账号存储也不该自己做

脚手架 `src/store.mjs` 的规矩写得很重：

> **只写 `~/.cache/magpie`，不碰 `~/.config/magpie`。**
> 插件对那里只有读的份 —— 写它等于改别人的状态。
> ⚠ **不要在这里存 token 的明文副本。要存就存 magpie 给的那份的引用（`auth.*`）。**

我 1.2.0 建了自己的 `accounts.json` 存明文 token，还要用户开 `127.0.0.1:3440` 才能加账号——
这既违反契约，也把「加账号」变成了必须开本地服务的操作。

**修法**：
1. 登录、续期、账号列表全部走 magpie 的 `plugin-auth.json`（由 `client.auth` 与 `auth.refresh` 维护）；
2. 删除自有账号库与 `/api/login`、`/api/signin-url`、`/api/cancel-signin`、`/api/import-accounts`、
   `/api/export-accounts`、`/api/delete-account` 等本地网关端点；
3. 本地服务只保留「看板/执行/定时」这类 magpie 页面拿不到的能力，且**不是加账号的前提**；
4. 面板上不再有「添加账号」按钮，改为一句「在 Magpie 的 Providers 里登录」；
5. `sources.dsh` / `sources.desktop` 保持默认关闭；账号只来自 magpie，不读 dsh。

### 问题 1 / 4「折叠块拥挤、11 件提醒」= UI 需要重做

现状：提醒区把「标题 + 3 行 + 展开其余」压在一个窄卡片里，行内文字与 aside 挤在同一行，
条目一多就成一堵墙；执行记录展开后内容又把行高顶乱。

**修法（结合脚手架 README 的「页面要能一眼看懂」）**：
1. 提醒按**类别分组**（账号状态 / 积分到期 / 需手动完成），每组一个可折叠小节，
   默认只展开「账号状态」，其余折叠并显示条数徽标；
2. 每条做两行布局：第一行标题 + 右侧时间/金额，第二行说明（超长省略 + title 全文），
   不再左右挤在一行；
3. 整块设 `max-height` + 独立滚动，条数再多也不把看板挤走；
4. 展开/收起用 `<details>` 语义（键盘可用、无 JS 也能开），状态存独立键；
5. 执行记录：失败的默认展开，但**日志区限高独立滚动**，行内只留「状态 / 动作 / 时间 / 一句话」；
6. 用统一的间距/字号 token，避免 4 套不同 padding。

## 2. magpie 适配（对齐脚手架契约）

| 契约 | 现状 | 目标 |
|---|---|---|
| `auth.methods[].authorize()` 返回 `{url, method:"auto", callback}` | 无（只有自有面板） | 两个构建各一项，magpie 弹浏览器 |
| `authorize()` 内不得等待 | — | 只取 URL 立即返回，等待在 `callback()` |
| `opened: false`（默认） | — | 由 magpie 打开，避免双窗口 |
| `auth.refresh()` 合并返回 | 有（写自己的库） | 返回字段，由 magpie 保存 |
| 不写 `~/.config/magpie` | 违反（写 plugin-auth.json） | 只通过 `client.auth`（宿主 API） |
| 不存 token 明文副本 | 违反（accounts.json） | 删除自有库 |
| `magpie.name` 显示名 | 无 | 加「WorkBuddy Pro」 |
| `usage.used` 必填 | 原生 provider 已有 | 保持 |
| 代理：宿主注入的 `*_PROXY` | 已在服务内删除 | 保持，并写进 README |

## 3. 验收

| # | 项 | 判据 |
|---|---|---|
| V1 | magpie 内点添加账号会弹浏览器 | 在 Magpie 窗口点「WorkBuddy → 登录」，系统浏览器打开腾讯登录页 |
| V2 | 登录完成自动写入 | 浏览器登录后，账号出现在 magpie 账号列表，`magpie providers` 显示已登录 |
| V3 | 不需要本地网关 | 全程不打开 3440 也能完成登录 |
| V4 | 不再依赖 dsh | 关掉 dsh 源，账号仍全部可用 |
| V5 | 提醒分组可折叠 | 11 条分成 3 组，默认只展开第一组，可滚动 |
| V6 | 执行记录 | 失败默认展开，日志区限高独立滚动 |
| V7 | 原有功能不回归 | 签到 / 任务 / 旅行 / 状态探测 / 定时 全部真机通过 |
| V8 | provider 等价 | `lib/provider.mjs` 与上游 md5 一致 |

---

## 4. 方向修正（按用户指示）

**只做 magpie 页面，删掉本机 3440 面板。** 项目交付物是一个 magpie 插件，不是一个自带管理网关的产品：
面板的存在会让「加账号 / 导入导出 / 看日志」都要多开一个网页，也让两套 UI 各自漂移（同一份快照，
两处渲染，一处改了另一处没改，已实际发生过）。

### 4.1 删除清单

| 删除 | 原因 |
|---|---|
| `public/`（index.html、app.js、style.css） | 面板页面本体 |
| `/`、`/app.js`、`/style.css` 静态路由 | 仅面板使用 |
| 页面文案里的 `http://127.0.0.1:3440` | 不再引导用户去面板 |
| `lib/server.mjs` 的 CLI 启动块 | 服务只作为插件宿主/子进程存在，不再是一个「可自己打开的产品」 |

保留：`/api/board`、`/api/status`、`/api/run`、`/api/config`、`/api/account`、`/api/page`、`/api/cancel`
——这些是 **magpie 页面通过 `magpie.options` 与工具** 使用的后端，不是给用户手动访问的界面。
服务仍然需要存在（页面沙盒没有网络，任务要跑在进程里），只是它不再是一个「网关控制面板」。

### 4.2 magpie 页面重做（本次重点）

1. **提醒**：按类别分折叠组（账号状态 / 积分到期 / 需要手动完成），每组标题 + 数量徽标，
   默认只展开「账号状态」；组内列表限高独立滚动；每条两行（标题 + 说明），不再左右挤压。
2. **最近执行**：每行一个作业（状态 / 动作 / 时间 / 一句话）；展开后**每个动作一个折叠条**
   （`✓ 检查续期 · 账号A · 查看结果`），失败动作默认展开并显示原因，数据与日志各自限高滚动。
   一个 15 条日志的失败作业不再是一整块 `pre`。
3. **账号**：药丸行（版本 / 企业 / 状态 / 无成长中心）+ 来源小字，长名字不挤掉药丸。
4. 页面顶部不再有「添加账号」；改为一句指向 Magpie Providers 的说明。

### 4.3 验收补充

| # | 项 | 判据 |
|---|---|---|
| V9 | 3440 面板已删 | `GET /` 返回 404；仓库无 `public/` |
| V10 | 页面无面板链接 | 页面文本里不出现 `127.0.0.1:3440` |
| V11 | 提醒分组 | 三组折叠 + 徽标，默认只开第一组 |
| V12 | 作业两段折叠 | 作业折叠 → 动作折叠 → 日志折叠；失败动作默认展开 |
| V13 | 所有 UI 信息都在 magpie 页面 | 账号状态、余额、任务、定时、执行记录与日志 |

---

## 5. 审计 5 轮结果（含一个被我第一次改错的 P0）

| 轮 | 主题 | 修掉的问题 |
|---|---|---|
| 1 | 面板是否真删干净 | `package.json.files` 仍列 `public`；版本/描述过时；缺 `magpie.name`；README 与页面文案多处仍指向已删面板与「导入 Magpie」；`delete-account` / `page-target` / `import` 死路径 |
| 2 | 登录契约与代理 | **P1** 原先全局删除 `*_PROXY`，会连带破坏同一宿主进程里其它插件的代理；Node 下 `NODE_USE_ENV_PROXY` 无法靠删除生效 → 改为只给供应商域名加 `NO_PROXY`（实测两运行时都直连成功、其它域名仍走宿主代理）；`plugin-auth.json` 读失败会抛异常拖垮整块看板 → 改为读失败即空 |
| 3 | 页面 UI | **P0** `style.css` 里残留旧的 `.job{display:grid;grid-template-columns:52px…}`，加载顺序在 `board.css` 之后、优先级相同，于是把新布局又压回 52px 一列——这才是「挤成一字一行」的真正原因；提醒区 `.wb-alerts` 定义重复；`wb-urgent` 未定义 |
| 4 | 数据与行为 | 「定时与设置」被删掉后没有任何入口能改时段/代理/来源 → 在页面补回设置折叠区，保存走 `pageRequest → saveConfig`（同一套 `validateConfig`）；`source:"desktop"` 的无令牌标记会画成坏账号 → 跳过 |
| 5 | 回归与测试 | 补：两套样式表不得争夺作业行、脚本 class 必须在样式表里、页面不得出现面板地址；测试 92 + 原生 314 全过，provider md5 未变 |

### 关键教训（写进代码注释）

1. **两个样式表同优先级**：`style.css` 在 `board.css` 之后加载，任何同名规则都会赢。删面板时留下了 `.job` 的旧网格规则，导致我第一轮「修好了」的截图其实仍是坏的那次布局。
2. **不要为了自己直连而删掉宿主的代理变量**：同一进程里还有别的插件。只对自己要访问的域名加 `NO_PROXY`。
3. **改 UI 必须看渲染结果**：`assert.match` 源码文本的测试全绿，而页面仍是一字一行。

## 6. 最终验收

| # | 项 | 结果 |
|---|---|---|
| V1 | magpie 内点登录弹浏览器 | ✅ `authorize()` 返回 `{url, method:"auto"}`，`opened` 未设；实测 `open` 打开腾讯登录页 |
| V2 | 登录后账号自动可用 | ✅ 账号落在 Magpie `plugin-auth.json`，插件只读它 |
| V3 | 不需要本地网关 | ✅ `GET /` 404；面板与 `public/` 已删 |
| V4 | 不依赖 dsh | ✅ `sources.dsh` 默认 false，本机已关；账号仅来自 magpie |
| V5 | 404 与 API 并存 | ✅ 根路径 404、`/api/status` 200 |
| V6 | 页面可改设置 | ✅ 设置区 5 个时段字段 + 时区/代理 + 3 个来源开关，保存 `ok:true` |
| V7 | 提醒分组 | ✅ 账号状态(1, 展开) / 需要你手动完成(5, 折叠) |
| V8 | 作业三层折叠 | ✅ 20 个作业中 8 个（失败）默认展开；首个作业 2 个动作折叠、其中失败的那个展开 |
| V9 | 代理不伤其它插件 | ✅ `NO_PROXY` 只加供应商域名，`HTTPS_PROXY` 保留 |
| V10 | provider 等价 | ✅ md5 `cb05e884…` |

---

## 7. 1.3.1：禁止自动展开 + 账号可移除（用户要求）

### 禁止自动展开

之前失败作业、失败动作、以及「账号状态」提醒组都会自己展开。现在**一律不自动展开**：
初始只显示标题行，展开全部来自用户点击，并记住每个作业 / 每个动作 / 每个日志 / 每个提醒组的开关状态。

- 作业行：`details.open = openedJobs.has(job.id)`（与状态无关）
- 动作行：`fold.open = openedResults.has(resultKey(job.id, r))`
- 日志行：独立键 `${job.id}:logs`
- 提醒组：默认空集合，不再默认展开「账号状态」

两个记录集合按当前列表裁剪，并受 200 条上限约束，避免页面长时间开着无限增长。

### 账号移除

magpie 的宿主 API 只给 `auth.set`，没有删除；账号移除是 magpie 自己的命令
`magpie plugin logout <provider>`（"forget the sign-in"）。所以：

- 页面每个 Magpie 账号行多一个「移除」按钮，走 `pageRequest → runner.logout(realm)`；
- 服务调用 `magpie plugin logout workbuddy|workbuddy-ai`，成功后立刻强制刷新看板；
- 提示明确写明粒度：**Magpie 按版本退出，该版本下登录过的所有账号一起移除**。

真机验证：点移除（请求 `{"action":"logout","realm":"cn"}`）→ `plugin-auth.json` 里 `workbuddy` 被移除、
`workbuddy-ai` 保留；恢复备份后 3 个账号回来。

### 本轮审计（R1–R5）修掉的问题

| 轮 | 问题 |
|---|---|
| 1 | 打开状态集合无界增长、旧作业键永久残留 → 按当前列表裁剪 + 200 上限 |
| 2 | 登录契约复核：两版本 `authorize()` 均 ~150–250ms 返回 `{url, method:"auto"}`、`opened` 未设；`NO_PROXY` 只加供应商域名，`HTTPS_PROXY` 保留 |
| 3 | `board.css` 内 6 处重复选择器（旧面板残留）→ 删除；窄窗口断点 640→760px，圆环列 240px 固定宽度改弹性 |
| 4 | 数据路径复核：快照含 `config`（设置表单可回填）、20 个作业都带 results/logs；签到真机通过；3 个账号都在 |
| 5 | 删除 `importToMagpie`、`addPageTarget`、`pageTargets`、`spawner/magpie` 等全部死代码与对应测试；无残留面板引用 |

测试：92 项 node + 314 项原生 bun 全过；provider md5 `cb05e884…` 未变。
