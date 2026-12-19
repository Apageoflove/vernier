#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""两次路测/两个版本的指标与事件对比：差异报告与 Top-N 回归项。"""
import argparse
import json
import sys
from pathlib import Path


def die(message, code=2):
    print(f"错误：{message}", file=sys.stderr)
    sys.exit(code)


try:
    import pandas as pd
except ImportError:
    die("缺少依赖 pandas，请先安装：pip install pandas。", 3)


def read_table(path):
    p = Path(path)
    if not p.is_file():
        die(f"找不到输入文件：{p}")
    if p.suffix.lower() in (".json", ".jsonl"):
        text = p.read_text(encoding="utf-8-sig")
        try:
            data = json.loads(text)
            if isinstance(data, dict):
                data = [data]
        except json.JSONDecodeError:
            data = [json.loads(line) for line in text.splitlines() if line.strip()]
        if not data:
            die(f"{p} 没有任何记录。")
        return pd.DataFrame(data)
    try:
        return pd.read_csv(p, encoding="utf-8-sig")
    except UnicodeDecodeError:
        return pd.read_csv(p, encoding="gb18030")


def metrics_diff(args):
    key, value = args.key, args.value
    base = read_table(args.baseline)
    cand = read_table(args.candidate)
    for df, tag in ((base, "基线"), (cand, "候选")):
        missing = [c for c in (key, value) if c not in df.columns]
        if missing:
            die(f"{tag}文件缺少列：{'、'.join(missing)}。实际列：{'、'.join(map(str, df.columns))}")
    frames = []
    for df, tag in ((base, "基线"), (cand, "候选")):
        part = df[[key, value]].copy()
        part[value] = pd.to_numeric(part[value], errors="coerce")
        bad = part[part[value].isna()]
        if not bad.empty:
            print(f"提示：{tag}有 {len(bad)} 行数值无法解析已忽略（如 {'、'.join(map(str, bad[key].head(3)))}）。", file=sys.stderr)
        frames.append(part.dropna(subset=[value]).drop_duplicates(subset=[key], keep="last"))
    b, c = frames
    merged = b.merge(c, on=key, how="outer", suffixes=("_基线", "_候选"))
    vb, vc = f"{value}_基线", f"{value}_候选"
    merged["差值"] = (merged[vc] - merged[vb]).round(6)

    def rate(row):
        base_v = row[vb]
        if pd.isna(base_v) or pd.isna(row[vc]) or base_v == 0:
            return None
        return round((row[vc] - base_v) / abs(base_v) * 100, 2)

    def status(row):
        if pd.isna(row[vb]):
            return "仅候选有"
        if pd.isna(row[vc]):
            return "仅基线有"
        if row["差值"] == 0:
            return "持平"
        worse = row["差值"] > 0 if args.worse_when == "up" else row["差值"] < 0
        return "回归" if worse else "改善"

    merged["变化率%"] = merged.apply(rate, axis=1)
    merged["结论"] = merged.apply(status, axis=1)
    merged = merged.sort_values("差值", key=lambda s: s.abs(), ascending=False, na_position="last")
    print("== 指标差异表 ==")
    print(merged.to_string(index=False))
    regressions = merged[merged["结论"] == "回归"]
    print(f"\n== Top-{args.top} 回归项（数值越{'大' if args.worse_when == 'up' else '小'}越差） ==")
    if regressions.empty:
        print("无回归项。")
    else:
        print(regressions.head(args.top).to_string(index=False))
    if args.output:
        merged.to_csv(args.output, index=False, encoding="utf-8-sig")
        print(f"\n已写出：{args.output}", file=sys.stderr)


def events_diff(args):
    event_col, time_col = args.key, args.time_col
    base = read_table(args.baseline)
    cand = read_table(args.candidate)
    for df, tag in ((base, "基线"), (cand, "候选")):
        if event_col not in df.columns:
            die(f"{tag}文件缺少事件列“{event_col}”。实际列：{'、'.join(map(str, df.columns))}")
    rows = []
    for event in sorted(set(base[event_col]) | set(cand[event_col]), key=str):
        b = base[base[event_col] == event]
        c = cand[cand[event_col] == event]
        row = {"事件": event, "基线次数": len(b), "候选次数": len(c)}
        if len(b) == 0:
            row["结论"] = "新增事件"
        elif len(c) == 0:
            row["结论"] = "消失事件"
        elif len(b) != len(c):
            row["结论"] = "次数变化"
        else:
            row["结论"] = "持平"
        if time_col and len(b) and len(c) and time_col in base.columns and time_col in cand.columns:
            bt = pd.to_numeric(b[time_col], errors="coerce").dropna()
            ct = pd.to_numeric(c[time_col], errors="coerce").dropna()
            if len(bt) and len(ct):
                row["首现偏移"] = round(float(ct.iloc[0] - bt.iloc[0]), 3)
        rows.append(row)
    table = pd.DataFrame(rows)
    print("== 事件对比 ==")
    print(table.to_string(index=False))
    for label in ("新增事件", "消失事件"):
        found = table.loc[table["结论"] == label, "事件"].tolist()
        print(f"\n{label}（{len(found)}）：" + ("、".join(map(str, found)) if found else "无"))
    if args.output:
        table.to_csv(args.output, index=False, encoding="utf-8-sig")
        print(f"\n已写出：{args.output}", file=sys.stderr)


def main(argv=None):
    parser = argparse.ArgumentParser(description="对比两个版本/两次路测的指标（metrics）或事件（events），输出差异报告与 Top-N 回归项。")
    parser.add_argument("baseline", help="基线文件（旧版本/上一次路测，CSV 或 JSONL）")
    parser.add_argument("candidate", help="候选文件（新版本/本次路测，CSV 或 JSONL）")
    parser.add_argument("--mode", choices=["metrics", "events"], default="metrics", help="对比模式（默认 metrics）")
    parser.add_argument("--key", help="metrics 模式的指标列名（默认 指标）；events 模式的事件列名（默认 事件）")
    parser.add_argument("--value", default="数值", help="metrics 模式的数值列名（默认 数值）")
    parser.add_argument("--time-col", default="时间", help="events 模式的时间列名（默认 时间；不存在则跳过时序偏移）")
    parser.add_argument("--worse-when", choices=["up", "down"], default="up", help="回归方向：up 数值越大越差（默认），down 越小越差")
    parser.add_argument("--top", type=int, default=10, help="Top-N 回归项条数（默认 10）")
    parser.add_argument("--output", help="把差异表另存为 CSV（UTF-8 带 BOM）")
    args = parser.parse_args(argv)
    args.key = args.key or ("指标" if args.mode == "metrics" else "事件")
    if args.mode == "metrics":
        metrics_diff(args)
    else:
        events_diff(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
