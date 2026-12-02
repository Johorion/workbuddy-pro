# WorkBuddy Pro —— 替代原生 WorkBuddy 插件的一体化插件

## 0. 目标

用一个 Magpie 插件同时接管原生 `@magpie-community/opencode-workbuddy-auth`（`workbuddy` /
`workbuddy-ai` 两个 provider）与本机既有的自动化能力（成长任务、连登、旅行、签到、看板、
定时），做到：

1. **provider 等价**：模型对话、模型列表、用量、签到、登录/续期、签名头、错误改写、
   企业头、Messages 路由 —— 逐项对齐原生实现。
2. **账号管理**：多账号统一视图，来自 Magpie `plugin-auth.json`（含 `workbuddy` /
   `workbuddy-ai`），页面可切换启用/停用、看余额与到期、发起登录。
3. **自动做任务领积分**：CN 成长中心全路径（v2 成长族 / v1 等级族 / 小程序族 / 专家族 /
   连登链 / 旅行 / 首只 Buddy / 礼包 / 补偿）+ 每日签到，全部幂等、串行、可定时。
4. **一体化页面**：Magpie 侧栏一个页面，看板 + 一键执行 + 定时 + 账号管理。
5. 不破坏本机其它资产：其余插件、provider、账号、`plugin-auth.json` 结构不动。

## 1. 资源映射

| 来源 | 用途 |
|---|---|
| `plugins-main/packages/workbuddy/index.mjs` | provider 全量实现（MIT，同仓），作为 `lib/provider.mjs` 基座 |
| 参考实现的 `*.mjs` | 自动化引擎 / 事件形状 / 看板 / 存储 / 调度，作为 `lib/*` 基座 |
| `plugins-main/packages/chat`、`fingerprint` | 页面 + 本地服务（`magpie.page.service`）范式 |
| `workbuddy-auto-signin-main`、`workbuddy2api-panel-main` | 签到与活动链路的交叉验证口径 |
| `WorkDaddy-main` | 成长任务白名单与端点口径（只取常量，不拷 AGPL 代码） |

## 2. 架构

```
workbuddy-pro/
  index.mjs            导出 WorkBuddyProPlugin（provider+auth+checkin+usage+config）
                       + server（页面本地服务，OpenCode v1 默认导出）
  lib/provider.mjs     原生 provider 全量（双站点、Messages、FLAGGED、gzip、刷新锁…）
  lib/events.mjs       事件形状 + 任务族规格 + 指纹
  lib/engine.mjs       任务编排（perform/actions）
  lib/client.mjs       带限流与续期的 HTTP 客户端
  lib/board.mjs        看板聚合（余额/用量/旅行/任务/连登）
  lib/storage.mjs      magpie 账号读取、配置、锁、日历
  lib/runner.mjs       作业队列 + 定时 + 页面请求
  lib/server.mjs       127.0.0.1 服务（页面与工具共用）
  page/                页面（board 渲染 + app 交互）
  test/                node --test 全量
```

## 3. 基线

- 环境：magpie 0.1.2400，内置 bun 1.4.4，Node v26.4.0。
- 账号：`plugin-auth.json` 现有 workbuddy/ai 账号保持不动；CN 账号从 dsh 凭据/页面登录新增。
- 已装插件 11 个，全部保持 on。
- 参考实现的那个旧插件继续保留（可在新插件稳定后由页面提示移除）。
- 记录：`../workbuddy-plus-baseline/env.txt`、源码 md5。

## 4. 验收（真机）

| # | 项 | 判据 |
|---|---|---|
| A1 | provider 列表 | `magpie providers` 出现 `workbuddy` / `workbuddy-ai`，模型数 > 0 |
| A2 | 模型列表 | `/v3/config` 拉取成功，模型 id 与原生一致 |
| A3 | 对话 | 两个 provider 各发一次真实流式对话，HTTP 200 且有 delta |
| A4 | 用量 | usage hook 返回 plan/windows，无 error |
| A5 | 签到 | CN 账号 checkin 返回 claimed/done，重复调用幂等 |
| A6 | 多账号 | 至少 2 个账号各自对话/用量/签到互不串号 |
| A7 | 账号管理 | 页面列出全部账号，启用/停用生效 |
| A8 | 任务 | CN 账号执行 tasks：已 claimed 的不重复领，可领的领到 |
| A9 | 连登链 | bonus：补签/兑换/抽奖按状态执行 |
| A10 | 旅行 | travel：idle→depart 或 arrived→claim |
| A11 | 页面 | Magpie 侧栏页面打开，数据与 API 一致 |
| A12 | 定时 | 写入 schedule 后 tick 按点触发（可用时间偏移验证） |
| A13 | 不破坏 | 其它 11 个插件仍 on，其它 provider 仍列 |

## 5. 审计（≥10 轮）

1. 接口契约（provider 字段/hook 形状）
2. 认证与续期（401/refresh 竞态/锁）
3. 幂等（任务/签到/旅行/礼包重复调用）
4. 账号隔离（多账号 header/uid/enterprise）
5. 错误处理（429/5xx/非 JSON/超时）
6. 数据一致性（看板与上游、状态机）
7. 并发（作业队列/定时/页面请求）
8. 安全性（token 不落日志、Host/Origin 校验、路径穿越）
9. 兼容（Node/Bun、无 Bun 的降级、跨平台路径）
10. 回归（原生测试口径、既有插件不受影响）
11. 可用性（页面交互、错误提示、空态）
12. 性能（看板刷新、大量任务、分页）

---

## 6. 执行结果（验收）

| # | 项 | 结果 | 证据 |
|---|---|---|---|
| A1 | provider 列表 | ✅ | `magpie plugin list`：`workbuddy`(15) / `workbuddy-ai`(22)；导入 CN 登录后 `magpie providers` 显示 15/15 |
| A2 | 模型列表 | ✅ | `/v3/config` 实测 CN 16 / AI 22 个 cli 模型 |
| A3 | 对话 | ✅ | 两站点各一次真实流式 200（CN deepseek-v4.1-flash / AI deepseek-v4.1-flash-sg） |
| A4 | 用量 | ✅ | usage hook：Free plan，Credits 窗口 + 重置时间 + notModels |
| A5 | 签到 | ✅ | 真实领取 +100 / 连登 25 天；重复调用返回「今天已签到」 |
| A6 | 多账号 | ✅ | 5 个账号（2 AI + 3 CN）各自独立余额/签到/任务，无串号 |
| A7 | 账号管理 | ✅ | `/api/page` enable/disable 生效，看板行同步；面板可导入 Magpie |
| A8 | 任务 | ✅ | 两账号任务链各跑一轮，扫尾补领命中「完成 1 次专家对话」+200 |
| A9 | 连登链 | ✅ | bonus 检查补签/兑换/抽奖/礼包/补偿（无可领时明确记录） |
| A10 | 旅行 | ✅ | idle → depart「咖啡馆」，arrived → claim（含 record_id 重试） |
| A11 | 页面 | ✅ | `page/data.js` 0600，5 账号，无令牌；三视图渲染 |
| A12 | 定时 | ✅ | tick 按点触发、同分钟不重复、checkin 时段独立 |
| A13 | 不破坏 | ✅ | 13 个插件全 on；其它 provider 13 个登录态不变；dsh 凭据只读 |

### 审计中发现并修复的关键问题

1. **宿主注入代理**（最严重）：Magpie 向插件注入自己的 `*_PROXY` 与 `NODE_USE_ENV_PROXY`，Bun 严格遵守，
   代理不可用/不转发时插件全部请求 ECONNREFUSED / 502；Node 下同样因为 `NODE_USE_ENV_PROXY` 复现。
   修法：服务进程启动时删除这些变量，子进程用白名单环境；用户要代理时用 `config.json.proxy`。
2. 服务跑在宿主进程里 → 每次点页面按钮重载插件就打断 45 秒节奏的任务：改为独立 detached 进程。
3. `.npmignore` 在 `files` 存在时无效 → 快照（含真实邮箱/余额）被打进包：`files` 加 `!page/data.js`，
   快照降为 0600。
4. 补签去重按「使用日」而非「被补日期」，同一断签日每天都花一张卡：改为按目标日期判重。
5. 国际版账号执行 bonus/activity/travel 会把 AI 令牌发到国内域名：按 realm 全面拦截。
6. activity 用 streak.days>0 判活跃（今天没活跃也会是真）：改用 heatmap.today.is_active。
7. `all` 不含签到、且没有可配置的签到时段：加入 `checkin` 处理器与 `08:50` 时段。
8. SIGTERM 立即释放端口 → 新旧服务同时调度同一账号：改为 drain（等作业结束）。
9. 静态文件读取失败在 writeHead 之后抛错 → 未捕获异常杀进程：先读后写。
10. 5xx/ECONNRESET 不重试、补充任务族把 5xx 当成空列表：加退避与 5xx 抛出。

---

## 7. 第二迭代：状态探测与两个版本的分离（1.1.0）

### 实测到的差异（决定了这次改法）

| 项目 | 国内版 `workbuddy` | 国际版 `workbuddy-ai` |
|---|---|---|
| 成长任务列表 | `/v2/activity/growth/tasks`，18–25 项，事件可推进 | `/activity/growth/tasks`，5 项「养虾等级」，**事件推不动** |
| 每日签到 | 有（`checkin-activity-status` + `daily-checkin`） | **活动不存在**（`active:false`）；官方插件也不给它签到 hook |
| 连登 / 旅行 / Buddy / 能量 / 抽奖 / 礼包 / 补偿 | 有 | **全无**（接口返回空对象） |
| 被限制账号的表现 | 计费、用量、任务、签到**全部 200**；聊 403 `11140` | 同左 |
| 本次实测 | 3 个账号 ok/受限各一 | `账号A` = restricted，`账号B` = ok |

### 由此修掉的逻辑

1. 国际版不再领取签到、不再跑成长链、不再进 `checkin/tasks/daily/night` 定时组；只读任务列表 + 健康探测。
2. 探针 = 一次 1-token 真对话，且**先续期**（否则每个 token 周期都会误报一次「登录失效」）。
3. 状态分类：restricted / expired / exhausted / limited / forbidden / upstream / unreachable / failed / unknown；
   `11128`（请求形状）绝不标记账号；2xx 也检查 content-type 与 in-band code。
4. 缓存：硬结论 30 分钟、软结论 5 分钟、全局 3 分钟下限；作业里撞上 11140/401/14018/429 立刻写回。
5. 受限账号不排进定时（`keepalive` 除外），签到与已达标任务的领奖照常。
6. 主登录失效而备用可用时，**看板与作业都用备用副本**（之前只有看板回退，作业仍用死令牌）。
7. 看板：状态药丸 + 原因；不可用账号不参与「今日 N/M」；小组件视图不再因 `today()===null` 崩溃（P0）。
8. 面板：状态列直接读 `/api/status`；账号卡显示"无成长中心"（国际版）。

### 本轮审计（R1–R10，两批）

第一批 5 轮（探针正确性 / 缓存 / 受限处理 / 版本语义 / 渲染与测试）与第二批 5 轮
（状态传播 / 成本 / 并发 / 安全 / 兼容回归）共发现 37 项，全部处理或明确保留：

- P0：不可用账号让小组件视图抛错并清空整页 → 已修 + 渲染兜底。
- P1：探针不续期导致每周期误报 → 已修；11128 被当成账号不可用 → 已修；
  受限账号连签到一起跳过 → 已修；作业用死副本 → 已修。
- P2：软结论缓存过久/过短、别名方向错、`/api/status` 与看板不同源、AI 计入今日分母、
  等级任务被当成可领、面板状态列不读新字段 → 全部修复。
- 明确保留：探针确实消耗一个极小 completion 并计入用量（这是唯一能区分"能读"与"能用"的办法，
  已在 README 写明，并用 3 分钟下限与软/硬 TTL 控制成本）。

### 真机复测（1.1.0）

| 项 | 结果 |
|---|---|
| 5 个账号状态 | restricted 1 / ok 2 / limited 2，与手工 curl 一致 |
| 国际版 `tasks` | 只读 5 项，`reason:"ai"`，无任何国内端点调用 |
| 国际版 `all` | 同上，不签到、不成长 |
| 国内签到 / 任务 | `+100` 幂等；任务列表读到 25 项、扫尾无新可领 |
| 旅行（主副本失效账号） | 「猫猫已出发：咖啡馆」——用的是可用副本 |
| 手动刷新 | 强制重探，状态与 `/api/status` 一致 |
| 测试 | 87 项 node + 314 项原生 bun 全过；provider md5 未变 |
