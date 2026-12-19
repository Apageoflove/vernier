#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""智驾感知/定位结果表分组统计：召回率、精确率、误检、漏检、Wilson 置信区间、样本量提示、双版本对比。"""
import argparse
import math
import sys
from pathlib import Path


def die(message, code=2):
    print(f"错误：{message}", file=sys.stderr)
    sys.exit(code)


try:
    import pandas as pd
except ImportError:
    die("缺少依赖 pandas，请先安装：pip install pandas openpyxl（读取 .xlsx 需要 openpyxl）。", 3)

RESULT_ALIASES = {
    "tp": "TP", "检出": "TP", "正确检出": "TP", "正确检测": "TP", "命中": "TP", "true positive": "TP",
    "fp": "FP", "误检": "FP", "误报": "FP", "虚警": "FP", "false positive": "FP", "false alarm": "FP",
    "fn": "FN", "漏检": "FN", "漏报": "FN", "未检出": "FN", "false negative": "FN", "miss": "FN",
    "tn": "TN", "正确拒绝": "TN", "true negative": "TN",
}


def read_table(path, sheet=None):
    p = Path(path)
    if not p.is_file():
        die(f"找不到输入文件：{p}")
    if p.suffix.lower() in (".xlsx", ".xlsm", ".xls"):
        try:
            return pd.read_excel(p, sheet_name=sheet or 0)
        except ImportError:
            die("读取 Excel 需要 openpyxl：pip install openpyxl。", 3)
    try:
        return pd.read_csv(p, encoding="utf-8-sig")
    except UnicodeDecodeError:
        return pd.read_csv(p, encoding="gb18030")


def wilson(k, n, z=1.959964):
    if n <= 0:
        return (None, None)
    p = k / n
    d = 1 + z * z / n
    center = p + z * z / (2 * n)
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return (max(0.0, (center - margin) / d), min(1.0, (center + margin) / d))


def summarize(df, group_cols, result_col, min_samples):
    missing = [c for c in group_cols + [result_col] if c not in df.columns]
    if missing:
        die(f"输入缺少列：{'、'.join(missing)}。实际列：{'、'.join(map(str, df.columns))}")
    mapped = df[result_col].map(lambda v: RESULT_ALIASES.get(str(v).strip().lower()))
    bad = df[mapped.isna()]
    if not bad.empty:
        values = "、".join(map(str, bad[result_col].unique()[:5]))
        die(f"结果列“{result_col}”存在无法识别的取值：{values}。支持 TP/FP/FN/TN 及中文 检出/误检/漏检/正确拒绝。")
    work = df.assign(_归类结果=mapped)
    rows = []
    for keys, g in work.groupby(group_cols, dropna=False):
        if not isinstance(keys, tuple):
            keys = (keys,)
        tp = int((g["_归类结果"] == "TP").sum())
        fp = int((g["_归类结果"] == "FP").sum())
        fn = int((g["_归类结果"] == "FN").sum())
        tn = int((g["_归类结果"] == "TN").sum())
        positive = tp + fn
        lo, hi = wilson(tp, positive)
        n = len(g)
        row = dict(zip(group_cols, keys))
        row.update({
            "样本量": n, "TP": tp, "FP": fp, "FN": fn, "TN": tn,
            "召回率": round(tp / positive, 4) if positive else None,
            "召回率95%CI": f"[{lo:.4f}, {hi:.4f}]" if lo is not None else "",
            "精确率": round(tp / (tp + fp), 4) if tp + fp else None,
            "漏检率": round(fn / positive, 4) if positive else None,
            "提示": "" if n >= min_samples else f"样本量 {n} < {min_samples}，指标仅供参考",
        })
        rows.append(row)
    return pd.DataFrame(rows)


def compare(base, cand, group_cols):
    merged = base.merge(cand, on=group_cols, how="outer", suffixes=("_基线", "_候选"))
    for metric in ("召回率", "精确率", "漏检率"):
        a, b = f"{metric}_候选", f"{metric}_基线"
        if a in merged and b in merged:
            merged[f"Δ{metric}"] = (merged[a] - merged[b]).round(4)
    return merged


def main(argv=None):
    parser = argparse.ArgumentParser(description="智驾感知/定位结果表分组统计：召回率、精确率、误检漏检、置信区间、样本量提示、版本对比。")
    parser.add_argument("input", help="结果表路径（.csv 或 .xlsx，UTF-8 可带 BOM）")
    parser.add_argument("--group-by", default="场景", help="分组列，逗号分隔，如 场景,天气,时段,版本（默认：场景）")
    parser.add_argument("--result-col", default="结果", help="结果列名（默认：结果），取值 TP/FP/FN/TN 或 检出/误检/漏检/正确拒绝")
    parser.add_argument("--compare", help="第二个结果表路径，用于版本/批次对比")
    parser.add_argument("--sheet", help="Excel 工作表名（默认第一个）")
    parser.add_argument("--min-samples", type=int, default=30, help="样本量提示阈值（默认 30）")
    parser.add_argument("--output", help="把统计表另存为 CSV（UTF-8 带 BOM，Excel 可直接打开）")
    args = parser.parse_args(argv)

    group_cols = [c.strip() for c in args.group_by.split(",") if c.strip()]
    if not group_cols:
        die("--group-by 至少要给一列。")
    base = summarize(read_table(args.input, args.sheet), group_cols, args.result_col, args.min_samples)
    if args.compare:
        cand = summarize(read_table(args.compare, args.sheet), group_cols, args.result_col, args.min_samples)
        table = compare(base, cand, group_cols)
    else:
        table = base
    print(table.to_string(index=False))
    if args.output:
        table.to_csv(args.output, index=False, encoding="utf-8-sig")
        print(f"\n已写出：{args.output}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
