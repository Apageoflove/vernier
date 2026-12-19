# DeepSeek Harness 移植声明

## 当前血统（现行实现）

`src/chat/usage.ts`（用量聚合）与 `workbench/stats.js`（统计展示）是本项目基于自身数据的独立实现，不再是下面两份来源的移植代码。

- 推导依据：`usage_steps` 表里持久化的逐步用量（input、cache_read、cache_write、output、step 计时与 response 元数据）、各步的 stage 归属与轮次边界，以及本项目自身的产品需求（缓存边界可见、未知价格与目录估价必须显式标注、上下文窗口未知时不显示百分比）。
- 聚合口径：一次读取持久化行，同时派生会话、stage、轮次三个视图；token 算术、计费输入（未命中 + 缓存读 + 缓存写）、缓存复用率、费用按币种分列、未计价步/轮次计数均由本项目代码实现。
- 展示口径：文案、交互与格式化（例如 `Intl` 的紧凑计数与四位小数金额）均为本项目原生实现，不沿用来源项目的表达。
- 样式：`app.css` 中的用量统计区块尺寸与配色沿用早期移植时确定的值，属于下面历史记录的一部分。

下面的表格、版权行与许可全文是**历史移植记录**，原样保留，用来说明早期版本曾经参考过哪些来源；它们描述的是历史，不是当前实现的来源。

## 历史移植记录（早期版本）

输入框下方的用量统计行（`workbench/stats.js`、`src/chat/usage.ts` 及配套的 `app.css` 样式）移植自 DeepSeek Harness（DSH）及其第三方插件 dsh-cost-meter，并做了修改。两处来源均为 MIT 许可，声明如下。

## 来源一：DeepSeek Harness（历史）

- 原项目：DeepSeek Harness（DSH）
- 版权：Copyright (c) 2026 DeepSeek
- 许可：MIT License（全文见文末）

| 执衡文件 | DSH 来源 | 移植内容 |
|---|---|---|
| `workbench/stats.js` 的格式化函数 | `packages/client/ui-conversation/src/client/chat/StatsLine.tsx` | `formatTokens`（K/M 分档、100 以下保留一位小数）、`formatDuration`（秒带一位小数、超过一分钟用 `2m42s`）、计费输入 = 未命中 + 缓存读 + 缓存写、缓存命中率取整、无数据的分组整体隐藏、溢出时仅在省略发生后给出 tooltip（500ms 延迟） |
| `workbench/stats.js` 的本地化文案 | `packages/client/ui-conversation/src/client/locales.ts` | `{turns} 轮 {steps} 步`、`{x} tok/s`、`缓存命中 {p}%`、`LLM {d}`、`工具调用 {d}`、`首 token 平均 {d}`、`首 token {seconds}秒` |
| `workbench/stats.js` 的速度格式化 | `packages/client/ui-conversation/src/client/chat/message-chrome.ts` | tok/s 大于等于 10 取整、以下保留一位小数；首 token 延迟 10 秒内一位小数、以上取整 |
| `workbench/stats.js` 的上下文圆环与面板 | `packages/client/ui-conversation/src/client/chat/skeleton/ContextMeter.tsx` 及同名 `.module.css` | 14px 圆环（r=5.5、stroke 2、-90° 起笔、dasharray 按百分比截取）、28px 触发按钮、264px 面板（圆角 12、右对齐向上弹出）、4px 分段条按占比切分且去掉零宽段、系统提示词/工具/对话消息三行及配色、外部点击或 Escape 关闭 |
| `workbench/stats.js`、`src/chat/usage.ts` 的速率口径 | `plugins/dsh-web-ui/packages/dsh-live-stats/src/projection.ts`、`client/TpsLine.tsx` | tok/s = 输出 token ÷（最后一块输出时间 - 第一块输出时间），且沿用最近一次测得的速率避免闪烁 |

## 来源二：dsh-cost-meter（历史）

- 原项目：dsh-cost-meter v1.8.6（DSH 第三方插件）
- 版权：Copyright (c) 2026 dsh-cost-meter contributors
- 许可：MIT License（全文见文末）

| 执衡文件 | dsh-cost-meter 来源 | 移植内容 |
|---|---|---|
| `workbench/stats.js` 的会话费用行与「费用明细」入口 | `lib/client.js`（`.cm-root`、`.cm-btn.cm-stat-entry`、会话行模板与命中率口径） | 会话行模板 `本会话 {amount} · 命中 {hitRate} · 输入 {input} · 缓存 {cache} · 输出 {output}`（命中率 = 缓存读 ÷ 计费输入，保留一位小数，无输入时显示 `—`；缓存 = 缓存读 + 缓存写；输入为未命中部分）；12px/20px 的「费用明细」按钮（padding 0 6px、flex-shrink 0、圆角 8、1px 边框）；货币符号 USD `$`、CNY `¥`、EUR `€`；无价格信息时省略金额 |
| `workbench/stats.js` 的费用明细弹窗 | `lib/client.js` 的统计弹窗（`docs/billing-statistics.md`） | `min(1160px, 94vw)`、padding 24、圆角 16 的模态框，带 × 关闭；按轮列出输入、输出、缓存读、缓存写与费用并给出合计 |

## MIT License 全文（两份许可文本相同，版权行各自见上）

```
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
