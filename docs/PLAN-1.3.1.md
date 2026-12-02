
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

- 页面每个 Magpie 账号行多一个「移除」按钮，走 `pageRequest` → `runner.logout(realm)`；
- 服务调用 `magpie plugin logout workbuddy|workbuddy-ai`，成功后立刻强制刷新看板；
- 提示明确写明粒度：**Magpie 按版本退出，该版本下登录过的所有账号一起移除**。

真机验证：点移除（请求 `{"action":"logout","realm":"cn"}`）→ `plugin-auth.json` 里 `workbuddy` 被移除、
`workbuddy-ai` 保留；恢复备份后 3 个账号回来。

### 本轮审计（R1–R5）修掉的问题

| 轮 | 问题 |
|---|---|
| 1 | 打开状态集合无界增长、旧作业键永久残留 → 按当前列表裁剪 + 200 上限 |
| 2 | 登录契约复核：两版本 `authorize()` 均 150–250ms 返回 `{url, method:"auto"}`、`opened` 未设；`NO_PROXY` 只加供应商域名，`HTTPS_PROXY` 保留 |
| 3 | `board.css` 内 6 处重复选择器（旧面板残留）→ 删除；窄窗口断点 640→760px，圆环列 240px 固定宽度改弹性 |
| 4 | 数据路径复核：快照含 `config`（设置表单可回填）、20 个作业都带 results/logs；签到真机通过；3 个账号都在 |
| 5 | 删除 `importToMagpie`、`addPageTarget`、`pageTargets`、`spawner/magpie` 等全部死代码与对应测试；无残留面板引用 |

测试：92 项 node + 314 项原生 bun 全过；provider md5 `cb05e884…` 未变。
