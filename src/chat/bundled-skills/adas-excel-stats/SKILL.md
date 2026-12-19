---
name: adas-excel-stats
description: 智驾感知/定位结果表（Excel/CSV）分组统计：按场景、天气、时段、版本算召回率、精确率、误检、漏检与漏检率，带 Wilson 置信区间和样本量提示，可对比两个版本的指标差异。
category: 智驾数据
triggers: 漏检率, 误检率, 召回率, 分组统计, 指标对比, 场景统计
---

# 智驾结果表分组统计

## 何时用
- 手里有一份感知/定位结果表（每行一个目标或一帧，带结果列），要按场景、天气、时段、版本分组算召回、精确率、误检、漏检。
- 要对比两个版本或两批数据的同一套指标，看哪一组在退化。

## 输入格式
CSV（UTF-8，可带 BOM）或 Excel（.xlsx）。必须包含：
- 分组列：默认 `场景`，也可以是 `天气`、`时段`、`版本` 等，用 `--group-by 场景,天气` 指定一到多列。
- 结果列：默认列名 `结果`，取值 TP / FP / FN / TN 或中文 检出 / 误检 / 漏检 / 正确拒绝。

## 步骤
1. 用 `skill_view` 打开本技能，记下尾部给出的“技能目录”。
2. 运行（python 用本机环境，需 pandas；读 .xlsx 还需 openpyxl）：
   `python -X utf8 <技能目录>/scripts/adas_excel_stats.py 数据.csv --group-by 场景,天气`
3. 版本对比：加 `--compare 另一份数据.csv`，得到基线/候选并列指标和 Δ 列。
4. 加 `--output 统计.csv` 把结果落盘（UTF-8 带 BOM，Excel 直接打开不乱码）。

## 产出
按组分组的样本量、TP/FP/FN/TN、召回率、精确率、漏检率、召回率 Wilson 95% 置信区间。样本量低于 `--min-samples`（默认 30）的组会在“提示”列标出“指标仅供参考”。

## 常见坑
- 结果列出现不认识的取值会直接报错并列出前几个取值，先清洗或统一映射再跑。
- 样本量小的组置信区间很宽，不要只看小数点后两位就下结论。
- 有些部门导出的 CSV 是 GBK：脚本先试 UTF-8（含 BOM）再退 GB18030，仍乱码就先转码。
- Windows 控制台跑 Python 记得加 `-X utf8`（或设 PYTHONUTF8=1），否则中文输出可能乱码。
- 样例数据在 assets/ 下（sample-detections-v1.2.csv、sample-detections-v1.3.csv、sample-detections-v1.2.xlsx），先拿样例跑通再换真实数据。
