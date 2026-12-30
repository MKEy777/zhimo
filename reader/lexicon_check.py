"""Validate the offline concept collection or find candidate passages in the local books.

Run from the book folder with python -m reader.lexicon_check [--pilot] [--json].
The optional --find TEXT --book b02 command only reads indexed local paragraphs.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path

from .backend.catalog import Catalog

ROOT = Path(__file__).resolve().parents[1]


def audit(catalog, *, pilot=False, full=False):
    issues = list(catalog.lexicon_problems)
    folder = catalog.root / "reader" / "lexicon"
    policy = json.loads((folder / "alias-policy.json").read_text(encoding="utf-8-sig"))
    check_books = {"b01", "b02", "b03"}
    if full:
        check_books = {b["id"] for b in catalog.books if not b["ref"] and b["id"] <= "b10"}
    elif pilot:
        check_books = {"b02", "b03"}
    topics = [d for d in catalog.concepts if check_books.intersection(d.meta["books"])]
    if pilot:
        topics = [d for d in topics if d.meta["parent"] == "ch02"]
    aliases = Counter()
    for d in topics:
        if d.id not in policy:
            issues.append(f"未分类 · {d.title}")
        for name, words in policy.get(d.id, {}).items():
            aliases[name] += len(words)
        covered = {catalog.docs[k].meta["book"] for k in d.meta.get("terms", [])}
        for book in sorted(check_books.intersection(d.meta["books"]) - covered):
            issues.append(f"{book} · 尚无独立概念 · {d.title}")
    raw = sum(len(json.loads(p.read_text(encoding="utf-8-sig"))) for p in folder.glob("b[0-9][0-9].json"))
    terms = catalog.terms
    if raw != len(terms):
        issues.append("原始词条数与加载数不一致")
    by_book = Counter(t.meta["book"] for t in terms)
    locations = Counter(p["doc"] for t in terms for p in t.meta["citations"])
    if not pilot:
        for volume in catalog.books[1]["docs"]:
            if not locations[volume]:
                issues.append(f"{volume} · 缺独立概念原文")
    for b in sorted(check_books - by_book.keys()):
        issues.append(f"无词条的著作 · {b}")
    for d in terms:
        if not d.meta["citations"]:
            issues.append(f"{d.id} · 缺原文")
        for p in d.meta["citations"]:
            orig = catalog.docs[p["doc"]]
            block = orig.blocks[p["i"]]
            if (orig.kind != "book" or orig.meta["book"] != d.meta["book"] or
                    block["hash"] != p["hash"] or block["text"].count(p["quote"]) <= p["nth"]):
                issues.append(f"{d.id} · 引文定位有误")
        if not any(d.meta["book"] in catalog.docs[t].meta["books"] for t in d.meta["topics"]):
            issues.append(f"{d.id} · 核对主题来源")
    pairs = {tuple(sorted((t.id, other))) for t in terms for other in t.meta["senses"]}
    duplicate = Counter((t.meta["book"],t.title) for t in terms)
    for (b, title), count in duplicate.items():
        if count > 1:
            issues.append(f"{b} · 同一著作词头重复 {title}")
    primary = Counter(t.meta["citations"][0]["doc"] for t in terms if t.meta["citations"])
    routes = catalog.study["routes"]
    cases = catalog.study["cases"]
    if not pilot:
        assigned = {key for route in routes for key in route["steps"]}
        for t in terms:
            if t.meta["book"] in check_books and t.id not in assigned:
                issues.append(f"{t.title} · 缺建议阅读顺序")
        if not cases:
            issues.append("缺跨书案例")
    return dict(revision=catalog.revision, terms=len(terms), books=dict(sorted(by_book.items())), byVolume=dict(locations),
                primaryVolumes=dict(primary),
                topics=len(topics), aliases=dict(aliases), sensePairs=len(pairs), routes=len(routes), cases=len(cases),
                links=sum(len(t.meta["links"]) for t in terms),
                citations=sum(len(t.meta["citations"]) for t in terms),
                claimsWithTerms=sum(bool(c.get("terms")) for c in catalog.claims), problems=issues)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pilot", action="store_true")
    parser.add_argument("--full", action="store_true", help="额外检查未扩展的其他著作")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--book")
    parser.add_argument("--find")
    args = parser.parse_args()
    catalog = Catalog(ROOT)
    if args.find:
        total = 0
        for d in catalog.docs.values():
            if d.kind != "book" or args.book and args.book not in (d.id,d.meta["book"]):
                continue
            for b in d.blocks:
                at = b["text"].find(args.find)
                if at >= 0:
                    print(d.id, b["i"], b.get("unit",""), b["text"][max(0,at-50):at+len(args.find)+100])
                    total += 1
                    if total >= 25:
                        return
        return
    report = audit(catalog, pilot=args.pilot, full=args.full)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f'{report["topics"]} 张主题卡 · {report["terms"]} 个独立概念 · {report["citations"]} 处原文 · {report["links"]} 条关系')
        for issue in report["problems"]:
            print(issue)
    if report["problems"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
