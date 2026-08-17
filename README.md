# dsh-usage

DSH（DeepSeek Harness）插件：统计今日（或指定日期）的 token 用量与费用，按 **模型价格** 与 **峰谷计费**（DeepSeek 官方峰谷定价）计算。含 **Web 左侧栏“今日费用”面板**（设置按钮上方）与 `/usage` 命令两种使用方式。

## 功能

- 扫描 `$DSH_HOME/sessions`（默认 `~/.dsh/sessions`）下所有会话日志（JSONL / zstd 压缩），折叠每次模型调用的用量：
  - 输入 · 缓存未命中（`inputTokens`）
  - 输入 · 缓存命中（`cacheReadTokens`）
  - 输出（`outputTokens`，含 reasoning tokens，不再重复计费）
- 按模型归集，并按 **高峰 / 空闲时段** 分开计费（DeepSeek 峰谷定价自 2026-08-17 起生效）：
  - 高峰时段（北京时间）：**09:00–12:00、14:00–18:00**
  - 空闲时段：其余时间，价格为高峰的一半
- **Web 侧栏面板**：注册 `usageToday` 会话投影单元，每个会话“今日”的用量与费用随
  `session.list` / `session.history` 的 `projections` 下发到浏览器；client 插件在
  侧栏底部（设置按钮上方）渲染“今日费用”卡片，跨会话汇总、每 20 秒自动刷新，
  点击可手动刷新。侧栏折叠时显示紧凑的 ¥ 图标。
- 注册 `/usage` 命令（Web 端直接输入），无需模型参与，不消耗 token。

## 安装

在 DSH 的 `web` profile 中安装：

```sh
# 方式一：dsh plugin（推荐，自动写入 profile 依赖）
dsh plugin --profile web add /path/to/dsh-usage

# 方式二：手动放置
#   将本包复制（或软链）到 ~/.dsh/profiles/node_modules/dsh-usage/
#   并在 ~/.dsh/profiles/web/package.json 的 dependencies 中登记
```

依赖：宿主端需要 `zod` 可解析（profile 共享 node_modules 已有；手动安装时如缺失，
在包内 `node_modules/zod` 放置软链即可）。

然后编辑 `~/.dsh/profiles/web/cordis.patch.yml`，追加：

```yaml
- insert:
    - id: dsh-usage
      name: 'dsh-usage'
      config:
        timezone: 'Asia/Shanghai'
        includeWorkspaces: 'all'
```

**重启 `dsh web` 使插件生效**（当前 Web profile 的 HMR 处于关闭状态，配置热更新不可用）。
重启后：
- 左侧栏底部、设置按钮上方出现“今日费用”卡片；
- 输入 `/usage` 可查看详细报表。

## 使用

### 侧栏面板

左下角（设置上方）显示：

```
今日费用          08-17
¥10.72
空闲 ¥3.22 · 高峰 ¥7.51
输入 327K · 输出 389K
```

每 20 秒自动刷新（数据来自宿主端投影，含冷会话）；点击卡片立即刷新。

### `/usage` 命令

在 Web 输入框输入斜杠命令：

| 命令 | 说明 |
|---|---|
| `/usage` | 今日（北京时）token 用量与费用 |
| `/usage today` | 同上 |
| `/usage yesterday` | 昨日 |
| `/usage 2026-08-17` | 指定日期 |
| `/usage all` | 全部历史 |

示例输出：

```
📊 DSH Token 用量与费用
统计范围：2026-08-17（Asia/Shanghai，今日）
峰谷计费：高峰 09:00–12:00、14:00–18:00；其余为空闲时段（半价）
会话日志：扫描 2 个，其中 2 个含用量事件

模型/时段                 输入未命中     输入命中       输出      费用(CNY)
deepseek-v4-flash
  空闲(半价)                80,554    26,083,968    108,070      1.91
  高峰                     179,462    51,227,648    205,075      7.51
  小计                     260,016    77,311,616    313,145      9.42

合计（今日）                                               ¥9.42
  空闲 ¥1.91 · 高峰 ¥7.51
```

## 配置

所有配置项均可选，默认值即 DeepSeek 官方峰谷定价（2026-08-17 生效）：

| 键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `timezone` | `string` | `'Asia/Shanghai'` | 计费时区（峰谷以北京时间为准） |
| `peakHours` | `[number, number][]` | `[[9,12],[14,18]]` | 高峰时段（整点、左闭右开） |
| `priceTable` | `object` | 见下 | 模型价格表，元/百万 tokens |
| `sessionsRoot` | `string \| null` | `$DSH_HOME/sessions` | 会话日志根目录 |
| `includeWorkspaces` | `'all' \| 'current' \| string[]` | `'all'` | 统计哪些工作区（`'current'` 仅当前 cwd；数组按 cwd 前缀匹配） |

默认价格表（元/百万 tokens，`[空闲价, 高峰价]`）：

```yaml
priceTable:
  deepseek-v4-flash:
    inputCacheHit:  [0.05, 0.1]    # 输入 · 缓存命中
    inputCacheMiss: [1.5, 3.0]     # 输入 · 缓存未命中
    output:         [4.5, 9.0]     # 输出
  deepseek-v4-pro:
    inputCacheHit:  [0.15, 0.3]
    inputCacheMiss: [4.5, 9.0]
    output:         [13.5, 27.0]
```

> 价格可能变动，请以 [DeepSeek API 官方定价页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) 为准；在 `config.priceTable` 中按模型名覆盖即可。未在表中配置的模型会照常统计 token，费用标记为未计费，并在报告中提示。

## 计费口径

- 与 `dsh-token-meter` 一致：同一 `(turn, step)` 只取最后一次报告的用量样本（重试/最终消息不重复计费）。
- 用量按事件发生时间（epoch ms）换算到配置时区，判断高峰/空闲。
- `reasoningTokens` 属于输出，不额外计费；DeepSeek 暂不对缓存写入（cache write）收费，故 `cacheWriteTokens` 不参与计费。
- 统计的是会话日志中的真实 provider usage（而非启发式估算）。

## 已知限制

- 正在写入的会话日志尾帧可能不完整：读取时按帧解码并容忍不完整尾帧（与 DSH 崩溃恢复语义一致），因此刚发生的用量可能尚未落盘，报告中会给出「数据截至」时间。
- 日志损坏会跳过该会话并在报告中给出告警，不影响整体统计。
- 命令结果只渲染文本；如需更丰富的展示（图表、面板），可在此基础上扩展 client 插件。
