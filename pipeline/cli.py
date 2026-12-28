from __future__ import annotations

import argparse
import io
import json
import os
import sys

from pipeline.catalog import discover_books
from pipeline.cross_book import build_cross_book
from pipeline.extract import extract_catalog_book
from pipeline.l0 import write_l0
from pipeline.l1 import write_l1
from pipeline.paths import BOOKS_DIR, OUTPUT_DIR, ROOT, WORK_DIR, book_work_dir
from pipeline.prepare import prepare_book
from pipeline.search import qmd_index, qmd_search
from pipeline.tools import chain_status
from pipeline.validate import validate_all
from pipeline.wiki import init_wiki, write_l35_stub


def main(argv: list[str] | None = None) -> int:
    _configure_output()
    parser = argparse.ArgumentParser(description="扫描书 OCR、蒸馏准备与跨书对比")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("doctor", help="检查环境")
    sub.add_parser("inspect", help="检测文本层 / 扫描件")
    extract_p = sub.add_parser("extract", help="提取为带页码的 Markdown")
    extract_p.add_argument("--book", help="只处理指定 slug 或文件名")
    extract_p.add_argument("--force-ocr", action="store_true", help="全部页面强制 OCR")
    prepare_p = sub.add_parser("prepare", help="切分章节并生成 pack / L0 / L1 / L2 草稿")
    prepare_p.add_argument("--book", help="只处理指定 slug")
    sub.add_parser("validate", help="检查 pack.json")
    sub.add_parser("cross", help="按议题归并跨书观点")
    run_p = sub.add_parser("run", help="inspect + extract + prepare")
    run_p.add_argument("--force-ocr", action="store_true")
    sub.add_parser("status", help="查看进度")
    sub.add_parser("wiki-init", help="初始化 reading-pipeline 知识库")
    sub.add_parser("l0", help="从 book.md 生成 L0 文本与标题")
    sub.add_parser("l1", help="按研究问题做 L1 匹配")
    index_p = sub.add_parser("qmd-index", help="更新原文、wiki 和读本的 qmd 索引")
    index_p.add_argument("--embed", action="store_true", help="同时生成向量")
    search_p = sub.add_parser("search", help="用 qmd 混合检索原文、wiki 和读本")
    search_p.add_argument("query", help="检索词")
    search_p.add_argument("-n", type=int, default=8, help="最多返回几条结果，默认 8 条")
    search_p.add_argument("--lex", action="store_true", help="只做关键词检索")
    sub.add_parser("chain", help="wiki-init + prepare + qmd-index --embed")

    args = parser.parse_args(argv)
    BOOKS_DIR.mkdir(parents=True, exist_ok=True)
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    if args.command == "doctor":
        return cmd_doctor()
    if args.command == "inspect":
        return cmd_inspect()
    if args.command == "extract":
        return cmd_extract(args.book, args.force_ocr)
    if args.command == "prepare":
        return cmd_prepare(args.book)
    if args.command == "validate":
        return cmd_validate()
    if args.command == "cross":
        return cmd_cross()
    if args.command == "run":
        return cmd_run(args.force_ocr)
    if args.command == "status":
        return cmd_status()
    if args.command == "wiki-init":
        return cmd_wiki_init()
    if args.command == "l0":
        return cmd_l0()
    if args.command == "l1":
        return cmd_l1()
    if args.command == "qmd-index":
        return cmd_qmd_index(args.embed)
    if args.command == "search":
        return cmd_search(args.query, args.n, lex=args.lex)
    if args.command == "chain":
        return cmd_chain()
    return 1


def cmd_doctor() -> int:
    info = chain_status()
    info["books"] = [book["title"] for book in discover_books()]
    info["maas_ocr"] = _maas_status()
    print(json.dumps(info, ensure_ascii=False, indent=2))
    missing = []
    for name in ("pymupdf", "requests", "docling", "pandoc", "qmd"):
        if not info[name]:
            missing.append(name)
    if not info["docling_models"]["ready"]:
        missing.append("docling_models")
    if not info["qmd_models"]["ready"]:
        missing.append("qmd_models")
    if not info["vendor"]["reading_pipeline"] or not info["vendor"]["book_to_skill"]:
        missing.append("vendor")
    if missing:
        print("缺少依赖: " + ", ".join(missing), file=sys.stderr)
        return 1
    if not info["maas_ocr"]["configured"]:
        print("扫描件 OCR 需要在 .env 中配置 MAAS_API_KEY。", file=sys.stderr)
        return 1
    return 0


def cmd_inspect() -> int:
    books = discover_books()
    if not books:
        print(f"把 PDF / EPUB / HTML / TXT 放到 {BOOKS_DIR}")
        return 1
    for book in books:
        chosen = book["chosen"]
        print(
            f"{book['slug']}: inputs={','.join(book['input_kinds'])} "
            f"use={chosen['strategy']} ocr={chosen.get('needs_ocr')}"
        )
        print(f"  - {chosen['reason']}")
        for source in book["sources"]:
            extra = ""
            if source["suffix"] == ".pdf":
                extra = (
                    f" kind={source.get('kind')} pages={source.get('pages')} "
                    f"weak={source.get('weak_pages')}"
                )
            elif source["suffix"] == ".epub":
                extra = f" chars={source.get('chars')}"
            print(f"  - {source['rel']}{extra}")
    return 0


def cmd_extract(book: str | None, force_ocr: bool) -> int:
    books = discover_books()
    if book:
        books = [
            item
            for item in books
            if book in {item["slug"], item["title"]} or book in item["title"]
        ]
    if not books:
        print("没有可提取的书。")
        return 1
    for item in books:
        print(
            f"extract {item['slug']} via {item['chosen']['strategy']}",
            flush=True,
        )
        meta = extract_catalog_book(item, force_ocr=force_ocr)
        extra = ""
        if meta.get("ocr_backend"):
            extra += f" ocr_backend={meta['ocr_backend']}"
        if meta.get("ocr_model"):
            extra += f" model={meta['ocr_model']}"
        if meta.get("pdf_engine"):
            extra += f" pdf_engine={meta['pdf_engine']}"
        print(
            f"{meta['slug']}: method={meta.get('method')} "
            f"ocr_pages={meta.get('ocr_pages', 0)} chars={meta['chars']}{extra}"
        )
    return 0


def cmd_prepare(book: str | None = None) -> int:
    catalog_slugs = [item["slug"] for item in discover_books()]
    slugs = [slug for slug in catalog_slugs if (WORK_DIR / slug / "book.md").exists()]
    if book:
        slugs = [slug for slug in slugs if book in slug]
        if not slugs:
            slugs = [
                path.name
                for path in WORK_DIR.iterdir()
                if (path / "book.md").exists() and book in path.name
            ]
    if not slugs:
        print("请先运行 extract。")
        return 1
    init_wiki()
    for slug in slugs:
        meta = prepare_book(slug)
        print(
            f"{slug}: chunks={meta['chunks']} "
            f"l1={meta.get('l1_depth')} l2={meta.get('l2')}"
        )
    return 0


def cmd_validate() -> int:
    report = validate_all()
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report.get("ok") else 1


def cmd_cross() -> int:
    payload = build_cross_book()
    init_wiki()
    write_l35_stub()
    print(
        f"ready={len(payload['ready_books'])} "
        f"topics={len(payload['topics'])} "
        f"conflicts={len(payload['conflicts'])}"
    )
    print(OUTPUT_DIR / "cross-book" / "COMPARE.md")
    return 0


def cmd_run(force_ocr: bool) -> int:
    if cmd_inspect() != 0:
        return 1
    if cmd_extract(None, force_ocr) != 0:
        return 1
    return cmd_prepare()


def cmd_status() -> int:
    rows = []
    for book in discover_books():
        slug = book["slug"]
        work = book_work_dir(slug)
        pack = OUTPUT_DIR / slug / "pack.json"
        status = "pending"
        if pack.exists():
            status = json.loads(pack.read_text(encoding="utf-8")).get("status", "pending")
        rows.append(
            {
                "slug": slug,
                "title": book["title"],
                "strategy": book["chosen"]["strategy"],
                "extracted": (work / "book.md").exists(),
                "prepared": (work / "chunks.json").exists(),
                "l0": (work / "headings.md").exists(),
                "l1": (work / "relevance.json").exists(),
                "pack_status": status,
            }
        )
    print(json.dumps(rows, ensure_ascii=False, indent=2))
    return 0


def cmd_wiki_init() -> int:
    info = init_wiki()
    print(json.dumps(info, ensure_ascii=False, indent=2))
    return 0


def cmd_l0() -> int:
    slugs = [path.name for path in WORK_DIR.iterdir() if (path / "book.md").exists()]
    if not slugs:
        print("请先运行 extract。")
        return 1
    for slug in slugs:
        meta = write_l0(slug)
        print(f"{slug}: chars={meta['chars']} headings={meta['heading_count']}")
    return 0


def cmd_l1() -> int:
    slugs = [path.name for path in WORK_DIR.iterdir() if (path / "book.md").exists()]
    if not slugs:
        print("请先运行 extract。")
        return 1
    init_wiki()
    for slug in slugs:
        meta = write_l1(slug)
        print(f"{slug}: depth={meta['recommended_depth']} matches={len(meta['rq_matches'])}")
    return 0


def cmd_qmd_index(embed: bool) -> int:
    try:
        payload = qmd_index(embed=embed)
    except (RuntimeError, OSError) as error:
        print(error, file=sys.stderr)
        return 1
    print(payload.get("status") or json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def cmd_search(query: str, limit: int, *, lex: bool = False) -> int:
    try:
        print(qmd_search(query, limit=limit, lex=lex))
    except (RuntimeError, ValueError, OSError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


def _configure_output() -> None:
    # Use UTF-8 by default for redirected output on Windows.
    if sys.platform != "win32" or os.environ.get("PYTHONIOENCODING"):
        return
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper) and stream.encoding != "utf-8":
            stream.reconfigure(encoding="utf-8", errors=stream.errors)


def cmd_chain() -> int:
    if cmd_wiki_init() != 0:
        return 1
    extracted = [path for path in WORK_DIR.iterdir() if (path / "book.md").exists()]
    if extracted and cmd_prepare() != 0:
        return 1
    return cmd_qmd_index(embed=True)


def _maas_status() -> dict[str, object]:
    from pipeline.maas_ocr import maas_configured, maas_settings

    settings = maas_settings()
    return {
        "configured": maas_configured(),
        "base_url": settings["base_url"],
        "model": settings["model"],
        "key_present": bool(settings["api_key"]),
    }


if __name__ == "__main__":
    raise SystemExit(main())
