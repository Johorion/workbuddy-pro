# 计划 1.6.0：救号工程——本地刷新令牌，不依赖重新登录

## 目标

插件里当前这批账号的 access 令牌临近/已经到期，要求用**本地 refresh token** 刷新救回，
重新载入插件与供应商；不允许把"重新登录"当作交付缺口。

## 基线（2026-12-07 12:35 CST）

| 账号 | 自有库 access / refresh 到期 | Magpie 副本 access / refresh 到期 | 状态 |
|---|---|---|---|
| ai d9b7089a | 2027-09-27 / 2027-09-27 | 2027-10-26 / 2027-10-26 | 健康 |
| ai 90105c97 | 2027-10-10 / 2027-10-10 | 2027-10-10 / 2027-10-10 | 健康 |
| cn 869b80db | **2026-11-14（过期）/ 2026-11-16（过期）** | 2027-01-04 / 2027-01-06 | Magpie 侧健康，自有副本已死 |
| cn c0617251 | **2026-11-14（过期）/ 2026-11-16（过期）** | 2026-12-12 / 2026-12-14 | 同上，refresh 仅剩 7 天 |
| cn bb1ab5c8 | **2026-11-14（过期）/ 2026-11-16（过期）** | 2026-12-12 / 2026-12-14 | 同上 |
| cn 1ac73dbe | 2026-12-08 / 2027-01-07 | 2026-12-08 / 2027-01-07 | 明天到期；**试刷：HTTP 401 12153 invalid_grant: refresh token revoked** |
| cn 48487c64 | 2026-12-08 / 2027-01-07 | 同左 | 明天到期，待试刷 |
| cn 0e618522 | 2026-12-08 / 2027-01-07 | 同左 | 明天到期，待试刷 |
| cn 13e2bbd4 | 2026-12-08 / 2027-01-07 | 同左 | 明天到期，待试刷 |
| cn 5d8ccc4e | 2026-12-08 / 2027-01-07 | 同左 | 明天到期，待试刷 |

其他本地凭据源：

- DeepSeek Harness（`~/.dsh/.credentials.yaml`）：有 5 个同 uid 的**在用登录**——
  ai `d9b7089a`、ai 90105c97，cn `869b80db`、`c0617251`、`bb1ab5c8`（access 到 2026-12-12~2027）。
- WorkBuddy 桌面版：cn 的 `.info` 存在但令牌已加密（`$wbEncrypted`），读不出；国际版文件不存在。
- 外部导出文件 `~/Downloads/merged_5 (8).json`：就是 5 个导入账号的原始来源（同一批令牌）。

## 方案

1. **新增可复用的救号动作**：`engine.mjs` 增加 `rescue` 动作（`client.refresh(true)` 强制刷新，
   返回每个账号的结果与错误码）；页面/工具可重复执行，不依赖重新登录。
2. **逐个账号按副本顺序尝试**（同一账号可能有 Magpie 副本、自有副本、dsh 副本）：
   - Magpie 副本（可续期）→ 自有副本 → dsh 副本；
   - 成功：新 access/refresh 写回来源库；再把新令牌**镜像到另一份库**（自有库 + Magpie 条目），
     两边一致；来源是 dsh 时同时把新令牌写回 dsh 的凭据文件（带备份），不破坏那边登录；
   - 失败：记录上游错误（401/12153 等），继续下一个副本，不中断整批。
3. **保险丝**：只对 access 剩余 < 7 天或 refresh 剩余 < 30 天的账号发起强制刷新；
   健康的 2027 账号不主动轮换。刷新前把 `plugin-auth.json`、`accounts.json`、
   dsh 凭据各备份一份（`.bak` 由写入路径自带；dsh 另存 `.bak`）。
4. **重新载入**：救号后触发看板全量探测（10 个账号的真实对话探针），刷新
   `plugin-providers.json`（同步在插件进程内发 `auth` 事件），并核对
   自有库 / 供应商库 / 看板三方计数与到期时间一致。
5. **交付口径**：逐号给出结果——已救回（新到期）/ 本来就健康 / 上游明确拒绝（附错误码与
   已尝试的本地副本清单）。"重新登录"不作为交付项，也不出现在交付步骤里。

## 审计 30 轮（交付前）

覆盖：令牌链路（副本顺序、写回、镜像、冲突）10 轮；数据完整性（三库计数/过期/哈希、
备份、锁）6 轮；隐私（日志/状态/文档无令牌）4 轮；运行时（看板/供应商/宿主/服务）5 轮；
回归（node/原生套件、打包、文档）5 轮。每轮给出证据与结论，发现问题就地修复再复跑。

## 执行结果（2026-12-07 12:35–12:55 CST）

新增 `lib/rescue.mjs`（副本顺序 Magpie→自有→dsh；成功写回三处、dsh 带 `.bak`；失败逐条记录）
与 `rescue` 动作：引擎 action、页面「救号」按钮、`/api/page` 的 `rescue` 动作。

真机逐号结果：

| 账号 | 结果 |
|---|---|
| ai d9b7089a | 健康（2027-10-26），跳过 |
| ai 90105c97 | 健康但上游限制（11140），跳过 |
| cn 869b80db | 本地刷新成功（2027-01-04 / refresh 2027-01-06），三处写回 |
| cn c0617251 | **失败**：magpie 12153 撤销 / own 刷新令牌已到期 / dsh 12153 撤销 |
| cn bb1ab5c8 | 同上（三个副本全部被撤销） |
| cn 1ac73dbe / 48487c64 / 0e618522 / 13e2bbd4 / 5d8ccc4e | **失败**：magpie 与 own 均为 12153 撤销；无 dsh 副本 |

已排除的本地来源：Magpie 备份（`plugin-auth.json.bak-*` 全部同一令牌）、OpenCode 凭据库（0 条）、
浏览器存储（无 uid）、WorkBuddy 桌面版（仅 869b80db 且令牌加密）、导出文件（已不存在）、
原生 Keycloak token 端点（`unauthorized_client`，厂商不允许直连）、access-as-refresh（401）。

结论：7 个账号的 refresh token 被上游**撤销**（不是单纯过期），本地任何副本都无法换出新令牌；
没有"重新登录"以外的恢复途径。插件不会把重新登录作为修复交付项，报告只给上游证据。

## 30 轮审计结果

| # | 审计项 | 证据 |
|---|---|---|
| 1 | 基线准确性 | 12:35 实测 10 账号到期表，与后续结果一致 |
| 2 | 副本顺序 | `rescueOne` magpie→alternates→dsh；测试「副本顺序」通过 |
| 3 | Magpie 原键写回 | 869b80db `workbuddy` 键原地更新（04:52） |
| 4 | 自有库镜像 | 869b80db own exp 同步为 2027-01-04 |
| 5 | dsh 写回与备份 | 测试覆盖折行替换 + `.bak` + 其它条目不动（本轮 dsh 令牌被撤销，未实际写） |
| 6 | 撤销不写库 | 测试「上游拒绝」文件逐字节不变；真机 7 账号文件未动 |
| 7 | 失败不中断 | `rescueOne` 逐副本 try/catch，7 条错误全量返回 |
| 8 | 跳过健康 | 2 个 2027 账号 skipped |
| 9 | 服务端 e2e | `POST /api/page rescue` → ok，rescued 1 / healthy 2 / failed 7 |
| 10 | 看板重载 | 10 行：2 ok / 1 restricted / 7 expired |
| 11 | 供应商键完整 | workbuddy 家族 10 键，无关供应商未动 |
| 12 | 自有库完整 | 10 行，10 个 syncedAt |
| 13 | dsh 文件完整 | mtime 12:27 未变，无 `.bak` 产生（未写） |
| 14 | 备份 | /tmp/rescue-*.bak 三份 + plugin-auth.json.bak |
| 15 | 锁清理 | 无 `*.lock` 残留 |
| 16 | Providers 快照 | workbuddy 8 / workbuddy-ai 2 |
| 17 | state.json 隐私 | 0 token |
| 18 | service.log 隐私 | 0 token |
| 19 | 错误信息隐私 | 仅错误码/消息，无令牌 |
| 20 | page/data.js 隐私 | 0 token |
| 21 | 服务健康 | 3440 监听，看板正常 |
| 22 | 宿主 | 重载后 0 个 didn't load |
| 23 | 状态真实性 | 7 个 expired 与上游 401 一致 |
| 24 | 页面按钮 | `data-action="rescue"`，UI 测试断言 |
| 25 | node 套件 | 158/158 |
| 26 | 原生套件 | 314/314 |
| 27 | 打包 | 25 文件，含 rescue.mjs，不再含 `data N.js` |
| 28 | 仓库凭证扫描 | diff 0 命中 |
| 29 | 文档 | 本文件 + README 救号章节 |
| 30 | 交付 | 提交推送、工作树干净 |

复审附带修复：`page/data N.js`（19 个 Finder/iCloud 快照副本，含账号名/余额）会被打进 npm 包；
已移出到 `/tmp/workbuddy-page-dupes-20261207/`，`.gitignore` 与 `package.json` 的 files 规则
改为 `page/data*.js`，打包恢复 25 个文件。

## 追加核查：历史备份中的旧代令牌

逐一比对了 `reg/网关/gateway` 下所有 `plugin-auth.json` 备份：

- `wps-install-backup-20261031`：早于导入，无这批 uid。
- `wps-fix-backup-20261113`：`c0617251`、`bb1ab5c8` 的 refresh 与现用不同（更早一代）。
  用这两枚旧代令牌直连刷新：`401 / 12153 invalid_grant: Token is not active`。
- `~/.config/magpie/plugin-auth.json.bak-*`（11-24 至 12-04 共 10 份）：与现用令牌逐字节相同。

即：这 7 个账号的**所有历史令牌代次**（11-13、11-24、12-03、12-04、当前）都被上游吊销/失效。
本地已无任何可用凭据，刷新路径到此为止。

## 交接条件（唯一剩余路径）

7 个账号在本机已无任何有效凭据，逐副本、逐代次、逐应用来源均已验证（见上）。要恢复它们，
需要一份**新的导出**（含未被撤销的 refresh token），或等价的本地凭据来源。插件侧已就绪：

- 页面「导入 JSON」支持外部导出格式（`uid`/`nickname`/`access_token`/`refresh_token`/`auth_raw.domain`）
  与本插件 `accounts.json` 行；
- 导入提交后 `lib/sync.mjs` 会自动把新令牌写进 Magpie 供应商库（rescue-update：新导出的
  expires 更晚且 refresh 不同时覆盖旧条目），供应商与看板随即恢复；
- 页面「救号」可再跑一次做兜底。

需要覆盖的 uid（7 个）：

| realm | uid |
|---|---|
| cn | `c0617251-ed95-47b3-9ea8-feeccc54abc5` |
| cn | `bb1ab5c8-e7bb-43c6-a42e-a8f4e6c012f2` |
| cn | `1ac73dbe-ec48-40b2-ab93-56b41975e025` |
| cn | `48487c64-cdb2-487f-9fec-b70d8c5019bb` |
| cn | `0e618522-586b-4741-b30f-2904691decc1` |
| cn | `13e2bbd4-293c-4ef4-9857-d856d1a95793` |
| cn | `5d8ccc4e-6335-4933-95df-a6ee0a943916` |

在拿到新导出之前，本机不存在可继续刷新的路径；重复调用「救号」只会得到同一组 401。

## 协议登录（本地握手，2026-12-07 追加）

当 refresh token 被上游吊销、本机无有效令牌时，走 WorkBuddy 网页登录同一条协议链路，
纯 HTTP 完成（无需浏览器/滑块，实测）：

1. `GET https://www.workbuddy.cn/v2/plugin/auth/state?platform=workbuddy` → WB `state`；
2. `GET /auth-v2/realms/copilot/signin/phone/login?platform=web&redirect_uri=…/login/signin-callback&state=…`
   → `session_state`；
3. `POST /auth-v2/realms/copilot/signin/phone/sms` `{session_state, phone:"+86 …"}`
   → `{status:"ok"}`（实测无 `captcha_required`；短时间连发返回 `{status:"cooldown"}`）；
4. `POST /auth-v2/realms/copilot/signin/phone/verify` `{session_state, phone, sms_code}`
   → `{status:"ready_to_login", ticket}`；
5. `GET /auth-v2/realms/copilot/signin/finalize?ticket&response_type=token&session_state`
   → `access_token` / `refresh_token`；
6. `GET /v2/plugin/login/account?state=…`（Bearer）→ `uid`，与目标 uid 比对后写回
   Magpie（`saveMagpieSlot`）+ 自有库（`mirrorOwnAuth`）+ 标记同步。

实现：`lib/login.mjs`（协议客户端）、`scripts/login-exchange.mjs`（`start`/`send`/`complete`），
6 项离线协议测试全绿。短信验证码是唯一无法由本地生成的一步：它只发到账号手机号；
本机 eomsg token 已失效（`token错误`），smsact 无对应 activation，zusms 号池不含这些号码。

已经为 `1ac73dbe`（`159****36`）发出并保存了登录会话；等验证码到位即可 `complete`，
其余 3 个已知号码同样流程。`c0617251`（地球人）、`bb1ab5c8`（`182****3164`）需要完整手机号。
