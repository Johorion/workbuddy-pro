# 计划 1.5.0：导入的账号同步为供应商账号（数据匹配）

## 需求

导入 JSON 的账号只进了本插件自有库，Magpie 的 Providers 页里 `workbuddy`（国内）与
`workbuddy-ai`（国际）仍各只有 1 个账号。要求：**供应商账号与本插件账号数据匹配，持久化**。

## 基线（2026-11-11 实测）

- `~/.config/magpie/plugin-auth.json` workbuddy 家族仅 2 键：
  - `workbuddy`（uid `869b80db…`，expires 2026-12-09）
  - `workbuddy-ai#rgquet`（uid `d9b7089a…`，expires 2027-10-26）
- `~/.config/workbuddy-pro/accounts.json` 10 行；**8 个 uid 无供应商账号**：
  ai `90105c97…`；cn `c0617251…` `bb1ab5c8…` `1ac73dbe…` `48487c64…` `0e618522…` `13e2bbd4…` `5d8ccc4e…`
- 测试基线：node 136 / 原生 314 全绿；git 干净 @ `f17f810`。

## 宿主机制（已核实，host-3a39bd2ac4ab.js）

- `client.auth.set({path:{id}, body})`：scope 外 `keyFor(id)` 原样返回 id → `setAuth(id, body)`；
  经 `changeAuth`（`authQueue` 串行 + `plugin-auth.json.lock`，与我们 `withLock` 同一把锁）原子写，
  写后 `send({event:"auth"})` 让 Magpie 实时刷新 Providers 数据。
- 键约定：家族 = `key.split("#")[0]`；首账号裸 id，后续 `id#<slot>`（`freshKey` 用随机 6 位，
  但键本身不透明，`accountsOf` 只按前缀过滤 → `workbuddy#<uid>` 合法且稳定）。
- `readAuth()` 按 mtime/size/ino 失效缓存，外部写入会被读到。

## 方案

**在插件进程内，把自有库行同步进 Magpie 供应商库（add-missing + rescue-update），走
`client.auth.set`。** 服务进程没有 client，不直接写 Magpie 文件。

1. `lib/sync.mjs`（新）：`syncImportedAccounts(client, opts)`
   - 读自有库 `accounts.json`（插件进程与服务的 dataDir 相同）；
   - 读 `<magpieDir>/plugin-auth.json`（config.json 的 `magpieDir` 优先，缺省默认）；**读失败即中止**（防误判重复）；
   - 对每个有 `access` 的行（realm → `workbuddy`/`workbuddy-ai`）：
     - 家族内已有同 uid 的键 → 跳过；除非 rescue：`row.expires > existing.expires + 5min` 且 refresh 不同
       （导出比 Magpie 现存更新，救活场景），此时只覆盖令牌字段、保留其余；
     - 缺失 → `auth.set({path:{id:"<provider>#<uid>"}, body:{type:"oauth", access, refresh, expires,
       refreshExpiresAt, tokenType, uid, accountId: name, domain, enterpriseId}})`；
   - 成功后在自有库行上记 `syncedAt`；
   - 模块级 promise 链串行化（工厂与 forward 可能并发触发）。
2. `lib/own-accounts.mjs`：`toStored` 带 `syncedAt`；`upsert` 像 refresh 一样保留旧值；
   `fromStored` 对已同步行 `readOnly: true`（续期权交给 Magpie，防止两边轮换同一 refresh 互踢）、
   note 注明；新增 `markSynced(realm, uid)`（带锁）。
3. `index.mjs`：两个工厂与 `forward()` 末尾各触发一次（幂等）；`auth.set` 不存在时记录并跳过。
4. 语义：同步后 Magpie 是唯一续期方（行主副本为 magpie、可续期；own 副本只读作回退）；
   自有库移除**不**删供应商账号（Magpie 拥有已同步账号的生命周期）；重新导入更新的导出可经 rescue 更新。
5. README 导入章节、版本 1.5.0。

## 审计 8 轮

| 轮 | 角度 | 判据 |
|---|---|---|
| A1 | 宿主契约 | `auth.set` 键/scope/锁/事件逐条对照 host 源码 |
| A2 | 键与正文 | 键 `provider#uid`；body 字段与现存条目同形；不覆盖既有 accountId |
| A3 | 幂等/并发 | 二次同步 0 写；串行链防重复；changeAuth 同锁 |
| A4 | 安全边界 | 读失败中止；rescue 仅在导出严格更新时；绝不删除供应商账号 |
| A5 | 续期权 | 同步后 own 只读、magpie 主副本可续期；saveMagpieAuth 不受影响 |
| A6 | 套件 | 新 8 项 + 原有 import「不动 Magpie 文件」断言仍成立（同步在插件进程，不在服务）；node+原生全绿 |
| A7 | 真机 | 触发宿主重载后 plugin-auth.json 增至 10 键，plugin-providers.json 刷新，Providers 页计数匹配 |
| A8 | 文档/交付 | README 契约更新、版本 1.5.0、提交推送 |

## 交付审计结果（8 轮）

| 轮 | 结论 | 证据 |
|---|---|---|
| A1 宿主契约 | 通过 | `client.auth.set({path:{id},body})`：scope 外 `keyFor` 原样用 id；`changeAuth` 经 `authQueue` 串行 + `plugin-auth.json.lock`（与我们 `withLock` 同一把）原子写；写后 `send({event:"auth"})` 实时刷新 Providers |
| A2 键与正文 | 通过 | 新键 `workbuddy#<uid>` / `workbuddy-ai#<uid>`（uid 即后缀，稳定可溯）；body 与现存条目同形（type/access/refresh/expires/refreshExpiresAt/tokenType/uid/accountId/domain/enterpriseId）；rescue 保留原 accountId |
| A3 幂等/并发 | 通过 | 9 项测试中「幂等」证明二次 0 写；模块级 promise 链串行化工厂与 forward 的并发触发；正机连续两次重载无重复键 |
| A4 安全边界 | 通过 | plugin-auth.json 读失败/结构不对 → 中止不盲写；rescue 仅当导出 expires 领先 5 分钟以上且 refresh 不同；从不删除供应商账号 |
| A5 续期权 | 通过 | 同步（含"家族已有"）后自有行 `syncedAt` → `readOnly` → `renewable=false`；看板 10 行主副本全部为 magpie；续期只发生在 Magpie 侧 |
| A6 套件 | 通过 | node 145/145（新增 sync 9 项）、原生 314/314；服务端既有断言「导入/续期不动 Magpie 文件」仍成立（同步在插件进程） |
| A7 真机 | 通过 | 08:51 基线 2 键 → 同步后 10 键；`plugin-providers.json` 刷新为 workbuddy 8 / workbuddy-ai 2；看板 10 行全部 magpie 主副本；7 ok / 1 limited / 1 restricted（账号自身状态） |
| A8 文档/交付 | 通过 | README 导入契约改写（同步、单一续期方、移除语义）；版本 1.5.0；npm pack 24 文件含 lib/sync.mjs |

## 复审修复（交付后全面审计发现）

1. **移除复活**：在 Magpie 移除已同步账号后，下一次同步会把它加回。已改为状态机：
   `syncedAt`（Magpie 持有）/ `unsyncedAt`（已从 Magpie 移除，尊重之，不复活；插件副本
   恢复由本插件续期）；uid 在 Magpie 重新出现（那边重新登录）→ 重新接管；重新导入
   → 重置移除标记，允许再次同步。
2. **rescue 误伤**：`type:"api"` / `source:"desktop"` 的条目不再被 oauth 正文覆盖。
3. **逐行容错**：单行 `auth.set` 失败不再中断整批，失败原因进 `errors` 随结果上报；
   失败行不带 `syncedAt`，下次重试。
4. 锁共存核查：宿主 `AUTH_LOCK_STALE=10s`（mtime 抢占）与插件 `withLock`（死主/10s/5min
   抢占）共用同一把锁，写均原子 —— 与既有 `saveMagpieAuth` 共存方式一致，无新增风险。
5. 真机幂等复核：宿主重载前后 `plugin-auth.json` sha256 完全一致（0 写、0 报错）。
   测试：sync 14 项（node 150/150，原生 314/314）。
