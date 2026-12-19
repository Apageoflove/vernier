---
name: adas-drive-log-diff
description: 对比两个版本或两次路测的指标与事件（CSV/JSONL）：指标差异表（基线 vs 候选、差值、变化率）、事件的新增/消失/次数变化与首现时序偏移，输出差异报告和 Top-N 回归项。
category: 智驾数据
triggers: 路测日志, 日志对比, 版本对比, 路测对比, 回归项
---

# 路测日志/版本指标对比

## 何时用
- 新版本上车前，拿这次路测和上次（或上一版本）的指标表对比，找回归项。
- 对比两次路测的事件日志，看新增了哪些告警、哪些事件消失了、次数变化。

## 输入格式
两种模式，文件都是 CSV / JSON / JSONL（UTF-8，可带 BOM）：
- metrics（默认）：每行一个指标，默认列 `指标`、`数值`（用 `--key`、`--value` 改）。
- events（`--mode events`）：每行一个事件，默认事件列 `事件`；有时间列时给 `--time-col 时间`（默认列名就叫 时间），额外算每类事件的首现偏移秒数。

## 步骤
1. 用 `skill_view` 打开本技能，记下“技能目录”。
2. 指标对比：
   `python -X utf8 <技能目录>/scripts/drive_log_diff.py 基线.csv 候选.csv --worse-when up --top 10 --output 差异.csv`
3. 事件对比：
   `python -X utf8 <技能目录>/scripts/drive_log_diff.py --mode events 基线.jsonl 候选.jsonl`

## 产出
- metrics：全量差异表（基线、候选、差值、变化率%、结论），以及按 |差值| 排序的 Top-N 回归项；`--output` 落盘。
- events：每个事件两边的次数、结论（新增事件/消失事件/次数变化/持平）、可选首现偏移；终端单独列出新增和消失清单。

## 常见坑
- `--worse-when up/down` 是全局方向：数值越大越差用 up（漏检数、延迟、漂移），越大越好用 down（召回率、成功率）。混合语义的指标表建议按语义拆成两组各跑一次，别把方向搞反。
- 指标名两边必须完全一致，否则被当成“仅基线有/仅候选有”，先对齐命名。
- 无法解析为数字的行会被忽略并在 stderr 提示行数，注意看提示。
- 时间列单位要统一（秒或毫秒别混用），否则首现偏移没有意义。
- 样例数据在 assets/ 下：sample-metrics-baseline.csv、sample-metrics-candidate.csv、sample-events-baseline.jsonl、sample-events-candidate.jsonl。
