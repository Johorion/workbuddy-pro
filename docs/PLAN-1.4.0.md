# 计划 1.4.0：账号 JSON 一键导入（外部工具导出格式）+ 自有账号库

## 需求

用户提供了一份外部账号管理工具导出的 JSON（`~/Downloads/merged_5 (8).json`，5 个国内版账号，
含 `access_token` / `refresh_token` / `auth_raw` / `profile_raw`）。要求：

1. 把这些账号加进插件（看板、定时、执行全部照常）；
2. 插件页面加一个「一键导入 JSON」按钮，以后随时可以再导。

**注意**：该文件是真实凭证（手机号 + 双 token）。它只存在于用户机器上；本仓库、测试、文档
一律不得出现它的任何真实值，测试用合成夹具。

## 文件形状（字段名，不含真实值）

```json
[{ "uid": "...", "nickname": "...", "email": "...",
   "access_token": "...", "refresh_token": "...", "token_type": "Bearer",
   "expires_at": 1796724108,            // 秒
   "auth_raw": { "accessToken": "...", "refreshToken": "...", "expiresIn": 2592000,
                 "refreshExpiresIn": 5183999, "tokenType": "Bearer", "domain": "www.codebuddy.cn" },
   "profile_raw": { "uid": "...", "nickname": "...", "phoneNumber": "..." },
   "created_at": 1794132090 }]          // 秒
```

解析规则：`access` 取 `access_token || auth_raw.accessToken`；`uid` 取 `uid || profile_raw.uid ||
JWT.sub`；`realm` 由 `auth_raw.domain` 判（`*.workbuddy.ai|*.codebuddy.ai` → ai；
`*.codebuddy.cn|*.workbuddy.cn|copilot.tencent` → cn），域名缺失时回退看 JWT `iss`；
`expires` = `expires_at`（>1e12 视为毫秒，否则秒×1000）；`refreshExpiresAt` =
`now + auth_raw.refreshExpiresIn×1000`，否则解 refresh JWT 的 `exp`；`name` =
`nickname || profile_raw.nickname || profile_raw.phoneNumber || email || uid`；
`addedAt` = `created_at`（秒×1000）。

## 架构

1. **自有账号库复活**：1.2.0 曾有 `lib/own-accounts.mjs`（`~/.config/workbuddy-pro/accounts.json`，
   0600 原子写、带锁、upsert by realm+uid），1.3.0 删除。本次按同一思路恢复并适配现在的
   `listAccounts`（`order.own` 排序位与 rank 注释早已预留）。
   - 来源标记 `source: "own"`，id `own:<realm>:<uid>`；
   - 有 refresh token 的导入账号**可续期**：`client.refresh()` 的写回按 source 分派到
     `saveOwnAuth`（新增），绝不写 magpie 的文件；
   - 与 magpie/dsh/desktop 同 uid 的账号按既有 rank 合并（magpie 可续期的优先，own 作回退副本）。
2. **传输**：页面沙盒无网络，唯一通道是 options.request → 插件重载 → `/api/page`（64KB 上限）。
   因此**分批**：页面按 JSON 字节数（≤24KB/批）切片，带 `importId/batch/total` 顺序提交，
   服务端在内存暂存（不落 state.json——凭证不进任何持久文件），最后一批提交合并入库。
   暂存 10 分钟过期、每会话 ≤500 账号、并发 ≤5 会话；服务重启丢暂存，页面会报错让用户重选。
3. **删除**：导入的账号必须能删（否则误导入只能手改文件）。看板行对 `source:"own"` 也显示
   「移除」，走新 action `own-remove`（页面直发，不经 magpie 的 `client.auth.remove`）。
4. **UI**：页头加「导入 JSON」按钮 + 隐藏 `<input type="file">`；读取→校验→分批→进度提示
   （复用底部提示条）；结束报「新增/更新/跳过」。文件 >2MB 或 >500 账号拒绝。
5. **基线修复（前置）**：`test/storage-runner.test.mjs` 两个测试把日期写死在 2026-10-29，
   而 `save()` 按真实时钟清理 7 天前的按日槽记录——11-08 已是 10 天前，槽记录一写就被清，
   「重启不重复执行」与「看板槽状态」两项失败。改为相对当前时间的日期（3 天前），UTC→北京
   映射不变（固定 UTC+8 无夏令时）。

## 不做的事

- 不加「导出」按钮（未要求；导出涉及刷新令牌脱敏，单独做）；
- 不给 own 来源加 settings 开关（显式导入的账号默认参与，可单个移除/停用）;
- 不在本次实现"只跑触发签到的那个账号"（PR #2 遗留建议，另行处理）。

## 审计 10 轮

| 轮 | 角度 | 判据 |
|---|---|---|
| A1 | 解析 | 真实形状的合成夹具：完整条目、最小条目、{accounts:[]}、单对象、缺 uid/缺 access/未知域名被拒且给出原因 |
| A2 | 存储 | 0600 原子写；upsert by realm+uid；重复导入=更新而非堆积；删除后行消失 |
| A3 | 合并 | listAccounts 出现 own 行；rank 与 magpie/dsh/desktop 正确；disabledAccounts 生效；slot/id 供页面用 |
| A4 | 传输 | 分批 ≤24KB；/api/page 64KB 内；同批重放幂等；暂存 10 分钟过期；note/state.json 不含任何 token |
| A5 | 续期 | mock fetch 下 own 账号 refresh 成功后写回 accounts.json；magpie 的 plugin-auth.json 一字不动 |
| A6 | 删除 | own-remove 后行消失；magpie 文件未被触碰 |
| A7 | 隐私 | 真实导入流程后：service.log、state.json、page/data.js 里 grep 不到任何 token/手机号 |
| A8 | 套件 | node 全量 + 原生 314 全过；npm pack 22+1 文件不含 docs/test |
| A9 | 真机 | 用真实服务把用户的 5 个账号导入，看板 8 个账号、健康探测跑过、服务日志无异常 |
| A10 | UI/交付 | 渲染截图核对按钮与提示；README；版本 1.4.0；远端同步；临时目录清理 |
## 交付审计结果（10 轮）

| 轮 | 结论 | 证据 / 修掉的问题 |
|---|---|---|
| A1 解析 | 通过 | 合成夹具覆盖完整条目、最小条目、`{accounts:[]}`、单对象、缺 uid / 缺 access / 未知域名；补上「本插件自己的 accounts.json 行」再导入（顶层 `realm/access/refresh/name/enterpriseId/addedAt`），并把「刷新令牌换了」时的 `refreshExpiresAt` 改为跟随新令牌，不再沿用旧令牌的到期时间 |
| A2 存储 | 通过 | `accounts.json` 0600、临时文件 + rename 原子写、`withLock` 串行；同 `realm+uid` 重复导入是更新；缺 `refresh_token` 的导出不抹掉已有的刷新令牌；并发两笔写不丢行 |
| A3 合并 | 通过 | 看板出现 `own` 行；与 Magpie 同 uid 时 Magpie 的登录优先、own 作回退副本；`renewable` 只对带 refresh 的 own 行为真；`disabledAccounts` 对导入行生效；行携带 `key`（页面 `slot`） |
| A4 传输 | 通过 | 页面每批 ≤24 KB 且 ≤32 行（服务端也校验 32 行）；`/api/page` 70 KB 请求被服务端断开且不落库；同批重放幂等；从第 1 批开始的会话被拒；会话 10 分钟过期、最多 5 个；`askWait` 每 3 s 重读快照直到拿到回答（提交可能等账号库的锁），45 s 上限 |
| A5 续期 | 通过 | mock 上游下 `client.refresh(true)` 把新 access/refresh/expires 写回 `accounts.json`；Magpie 的 `plugin-auth.json` 一字不动；续期期间被改过的行以 `conflict` 拒绝覆盖，行已删除时明确报错 |
| A6 删除 | 通过 | `own-remove` 只删 `own:` 行，Magpie 文件逐字节不变；再删一次报「没有这个导入的账号」；看板立刻掉行 |
| A7 隐私 | 通过 | 真实导入后 `state.json`、`service.log`、`page/data.js` 中 grep 不到 `access_token` / `refresh_token` / JWT / 真实手机号；仓库内长令牌扫描只剩合成的 `imp-*` 夹具 |
| A8 套件 | 通过 | `node --test test/*.test.mjs` 136/136；原生 `magpie-bun test test/native` 314/314；`npm pack --dry-run` 23 个文件，含 `lib/own-accounts.mjs`，不含 `docs/`、`test/`、`page/data.js` |
| A9 真机 | 通过 | 经真实 `POST /api/page`（两批 20,413 + 13,609 字节）导入用户 5 个账号：`added=5 replaced=0 problems=0`；账号库 10 行（ai 2 / cn 8）、0600；看板 10 行（2 Magpie + 8 own），健康探测 9 个 ok、1 个 11140 受限（账号自身状态） |
| A10 UI/交付 | 通过 | 页头「导入 JSON」按钮 + 隐藏 file input；进度「第 x/y 批」；结束报「新增/更新/跳过」；导入行「移除」使用页面内确认与官方 toast（`ACTION_TEXT` 增加 `import`/`own-remove`，导入完成 toast 报新增/更新数）；README 增加导入章节；版本 1.4.0 |
