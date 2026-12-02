# 计划：把插件开关移到账号列表下面（placement: "top"）

## 需求

供应商卡片（Magpie → Providers → WorkBuddy）点开后，插件自己声明的开关被画在**模型列表下面**，
要一直往下翻才看得到。要求：开关出现在**账号列表下面、Routing 上面**，打开卡片就能看到。

## 官方机制（已从 magpie 二进制确认，不是猜的）

`auth.options` 每项支持 `placement` 字段（magpie `optionsOf()`）：

```js
// magpie-src: optionsOf
placement: o.placement === "top" ? "top" : undefined,

// 渲染（pluginOptionsField）:
// Those that say placement "top" are drawn under the accounts, above Routing
// (#5269); the rest under the models.
const opts = all.filter((o) => (o.placement === "top") === !!top);
```

约束（同一处代码）：

- `key`：`/^[a-z0-9_-]{1,40}$/`，重复 key 只取第一个；
- `label` 必填、trim 后 ≤60 字符，没有 label 的整项丢弃；
- `description` ≤300；`default`、`confirm`、`labels`/`descriptions`/`confirms`、
  `filtersModels` 都是可选；
- 最多 `MAX_OPTIONS = 16` 项；
- 老版本 magpie 不认 `placement`，会退回"画在模型下面"——即退化不是回归。

## 基线（改动前，命令 + 期望）

| 项 | 命令 | 基线值 |
|---|---|---|
| 测试 | `node --test test/*.test.mjs` | **121 pass / 0 fail** |
| 原生等价 | `HOME=$(mktemp -d) ~/.cache/magpie/bun/1.4.4/magpie-bun test test/native` | **314 pass / 0 fail** |
| provider 开关数（国内版） | 运行时读 `hooks.auth.options` | `["free_only","extended_catalog"]` |
| provider 开关数（国际版） | 同上 | `["free_only"]` |
| 两个开关的 `placement` | 同上 | 均为 `undefined`（所以画在模型下面） |
| HEAD | `git rev-parse --short HEAD` | `f6f8485` |

## 改动

1. `lib/provider.mjs`：给 `free_only` 与 `extended_catalog` 两项都加 `placement: "top"`。
   - 两项都是"关于整个插件/整个列表"的开关，符合官方注释里 top 的语义（a switch about the
     whole plugin, #5269）；`free_only` 带 `filtersModels: true`，它同样在改列表，也该在上面。
   - 国际版没有 `extended_catalog`，所以它只有一个开关；同样置顶。
2. 只在 provider 侧改，页面与 service 不动 —— magpie 读的是 `auth.options` 声明，不是我们的文件。
3. 测试：新增断言，锁住
   - 两个 provider 声明里每个 option 的 `placement` 都是 `"top"`；
   - 每个 option 都满足官方约束（key 正则、label 非空 ≤60、description ≤300、key 不重复）；
   - 国际版不出现 `extended_catalog`（防回归：#1 已经这样，别在加字段时改坏）。
4. `README`：在讲开关的地方补一句"开关在账号列表下面"，让用户知道去哪找。

## 兼容与验证

- 老 magpie（不认 `placement`）：退回模型下面，行为与今天一致，不报错（`optionsOf` 只是忽略该字段）。
- 新 magpie：开关出现在账号列表下方、Routing 上方。
- 功能不变：`placement` 只影响渲染位置，`optionValues()` / `magpie.option()` 读取路径不经过它。

## 审计 5 轮

| 轮 | 角度 | 判据 |
|---|---|---|
| R1 | 契约 | 用真实 `optionsOf` 逻辑离线重算：字段全部通过校验，`placement === "top"`，无被丢弃项 |
| R2 | 功能 | 121 项测试 + 314 项原生全过；默认列表（真实账号）与改动前一致 |
| R3 | 兼容 | 老 magpie 路径：去掉 `placement` 后 `optionsOf` 输出仍完整；开关读取不依赖 placement |
| R4 | 国际化 | `labels`/`descriptions` 四种语言齐全，长度都在限内 |
| R5 | 交付 | 仓库干净、HEAD 与远端一致、发布包 22 文件、无个人信息 |
## 审计结果（5 轮）

| 轮 | 角度 | 结果 |
|---|---|---|
| R1 | 契约：用 magpie 真实 `optionsOf` 逻辑离线重算 | 国内版 2 项、国际版 1 项，**丢弃 0 项**，全部 `placement: "top"` |
| R2 | 功能 | 123 项 node + 314 项原生全过；真实账号默认列表 OFF 17 / ON 49，`dropped: (none)`，与基线一致 |
| R3 | 老 magpie 兼容 | 去掉 `placement` 后 key/label/descriptions/filtersModels 全部完整；`optionValues` 式读取只取 key+default，不经 placement |
| R4 | 国际化 | 四种语言（zh / zh-TW / ja / de）齐全；label ≤60、description ≤300，无截断 |
| R5 | 交付 | 发布包 22 文件无 docs/test/data.js；工作区无个人信息；原生用例复跑 314 全过 |

## 一处判断

`free_only` 带 `filtersModels: true`（它也在改列表），一并置顶。官方注释里 top 是给
"a switch about the whole plugin" 的——这个 provider 的两个开关都是关于整份模型列表的，
不属于某个账号或某个模型，所以都该在账号列表下面。
