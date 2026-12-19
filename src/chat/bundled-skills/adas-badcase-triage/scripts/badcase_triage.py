#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""智驾 bad case 自动归类：感知+定位失效分类体系，规则+关键词归类，统计占比并输出待人工复核清单。"""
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

# 顺序即优先级：系统级失效在前，感知类在后。多类别命中时自动类别取第一个，但一定进复核清单。
RULES = [
    ("重定位失败", ["重定位", "relocali"]),
    ("定位漂移", ["定位漂移", "位姿漂移", "漂移", "drift"]),
    ("地图不一致", ["地图不一致", "地图未更新", "地图过期", "地图缺失", "地图错误", "高精地图", "hd map", "地图匹配失败"]),
    ("时间同步", ["时间同步", "时间戳", "时钟", "不同步", "授时", "time sync"]),
    ("标定问题", ["标定", "外参", "calib"]),
    ("ID跳变", ["id跳变", "id 跳变", "跳变", "换id", "id切换", "id 切换", "id switch"]),
    ("跟踪断裂", ["跟踪断裂", "轨迹断裂", "轨迹丢失", "跟丢", "断轨", "track loss"]),
    ("速度估计误差", ["速度估计", "速度不准", "速度偏差", "测速", "velocity"]),
    ("尺寸/朝向误差", ["尺寸", "朝向", "角度误差", "heading", "长宽高"]),
    ("遮挡/截断", ["遮挡", "截断", "occlu", "truncat"]),
    ("误检", ["误检", "误报", "虚警", "幽灵", "false alarm", "false positive"]),
    ("漏检", ["漏检", "漏报", "未检出", "没检出", "未检测到", "没检测到", "miss"]),
]
TAXONOMY = [name for name, _ in RULES]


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


def hits_for(text):
    lowered = str(text).lower()
    hits = []
    for name, keywords in RULES:
        for kw in keywords:
            if kw in lowered:
                hits.append((name, kw))
                break
    return hits


def main(argv=None):
    parser = argparse.ArgumentParser(description="按感知+定位失效分类体系给 bad case 自动归类，统计占比并输出待人工复核清单。")
    parser.add_argument("input", help="bad case 列表（CSV/JSON/JSONL，UTF-8 可带 BOM）")
    parser.add_argument("--text-col", default="描述", help="描述文本列名（默认：描述）")
    parser.add_argument("--label-col", help="既有标注列名；取值属于分类体系时直接采信")
    parser.add_argument("--output", help="明细结果 CSV（UTF-8 带 BOM）")
    parser.add_argument("--review-output", help="待人工复核清单 CSV（UTF-8 带 BOM）")
    args = parser.parse_args(argv)

    df = read_table(args.input)
    if args.text_col not in df.columns:
        die(f"缺少描述列“{args.text_col}”。实际列：{'、'.join(map(str, df.columns))}")
    if args.label_col and args.label_col not in df.columns:
        die(f"缺少标注列“{args.label_col}”。实际列：{'、'.join(map(str, df.columns))}")

    categories, bases, reviews, candidates = [], [], [], []
    for _, row in df.iterrows():
        label = str(row[args.label_col]).strip() if args.label_col else ""
        if label in TAXONOMY:
            categories.append(label)
            bases.append("既有标注")
            reviews.append(False)
            candidates.append("")
            continue
        hits = hits_for(row[args.text_col])
        if not hits:
            categories.append("未归类")
            bases.append("无关键词命中")
            reviews.append(True)
            candidates.append("")
        elif len(hits) == 1:
            name, kw = hits[0]
            categories.append(name)
            bases.append(f"关键词：{kw}")
            reviews.append(False)
            candidates.append("")
        else:
            categories.append(hits[0][0])
            bases.append("多类别命中：" + "、".join(f"{n}（{k}）" for n, k in hits))
            reviews.append(True)
            candidates.append("|".join(n for n, _ in hits))

    df = df.copy()
    df["自动类别"] = categories
    df["归类依据"] = bases
    df["需人工复核"] = ["是" if r else "" for r in reviews]
    df["候选类别"] = candidates

    summary = df["自动类别"].value_counts().rename_axis("类别").reset_index(name="数量")
    summary["占比%"] = (summary["数量"] / len(df) * 100).round(1)
    print("== 归类占比 ==")
    print(summary.to_string(index=False))
    review_df = df[df["需人工复核"] == "是"]
    print(f"\n共 {len(df)} 条，待人工复核 {len(review_df)} 条（未归类或多类别命中）。")
    if args.output:
        df.to_csv(args.output, index=False, encoding="utf-8-sig")
        print(f"已写出明细：{args.output}", file=sys.stderr)
    if args.review_output:
        review_df.to_csv(args.review_output, index=False, encoding="utf-8-sig")
        print(f"已写出待复核清单：{args.review_output}", file=sys.stderr)
    elif len(review_df):
        print("\n== 待人工复核 ==")
        print(review_df.to_string(index=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
