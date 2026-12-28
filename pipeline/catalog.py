from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from pipeline.epub_extract import extract_epub
from pipeline.inspect_source import inspect_file
from pipeline.paths import BOOKS_DIR, WORK_DIR, slugify

SOURCE_SUFFIXES = {".pdf", ".epub", ".txt", ".md", ".html", ".htm", ".mobi", ".azw3"}
SKIP_HTML_NAMES = {"cover.html"}


def discover_books(books_dir: Path | None = None) -> list[dict[str, Any]]:
    root = books_dir or BOOKS_DIR
    books: list[dict[str, Any]] = []
    if not root.exists():
        return books
    for path in sorted(root.iterdir(), key=lambda item: item.name):
        if path.name.startswith(".") or path.name == ".gitkeep":
            continue
        if path.is_file() and path.suffix.lower() in SOURCE_SUFFIXES:
            books.append(_book_from_files(path.stem, [path], root))
        elif path.is_dir():
            files = [
                item
                for item in sorted(path.rglob("*"))
                if item.is_file() and item.suffix.lower() in SOURCE_SUFFIXES
            ]
            if files:
                books.append(_book_from_files(path.name, files, root))
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    (WORK_DIR / "catalog.json").write_text(
        json.dumps(books, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return books


def _book_from_files(title: str, files: list[Path], root: Path) -> dict[str, Any]:
    sources = []
    for path in files:
        rel = str(path.relative_to(root)).replace("\\", "/")
        entry: dict[str, Any] = {
            "path": str(path),
            "rel": rel,
            "suffix": path.suffix.lower(),
            "name": path.name,
        }
        if path.suffix.lower() == ".pdf":
            report = inspect_file(path)
            entry.update(
                {
                    "kind": report["kind"],
                    "pages": report["pages"],
                    "needs_ocr": report["needs_ocr"],
                    "weak_pages": len(report.get("force_ocr_pages") or []),
                    "weak_page_ratio": report.get("weak_page_ratio"),
                }
            )
        elif path.suffix.lower() == ".epub":
            entry.update(_probe_epub(path))
        elif path.suffix.lower() in {".html", ".htm"}:
            text = path.read_text(encoding="utf-8", errors="replace")
            entry.update({"kind": "html", "chars": len(text), "needs_ocr": False})
        elif path.suffix.lower() in {".txt", ".md"}:
            text = path.read_text(encoding="utf-8", errors="replace")
            entry.update({"kind": "text", "chars": len(text), "needs_ocr": False})
        else:
            entry.update({"kind": path.suffix.lower().lstrip("."), "needs_ocr": False})
        sources.append(entry)

    chosen = pick_source(sources)
    return {
        "slug": slugify(title),
        "title": title,
        "sources": sources,
        "chosen": chosen,
        "input_kinds": sorted({item["suffix"] for item in sources}),
    }


def pick_source(sources: list[dict[str, Any]]) -> dict[str, Any]:
    clean_html = [
        item
        for item in sources
        if item["suffix"] in {".html", ".htm"} and "clean" in item["name"].lower()
    ]
    if clean_html:
        return {
            "strategy": "html-clean",
            "reason": "同目录有清洗后的 HTML，优先作为正文。",
            "files": [item["path"] for item in sorted(clean_html, key=_html_order)],
            "kind": "html",
            "needs_ocr": False,
        }

    epubs = [item for item in sources if item["suffix"] == ".epub" and item.get("chars", 0) >= 800]
    if epubs:
        best = max(epubs, key=lambda item: item.get("chars", 0))
        return {
            "strategy": "epub",
            "reason": "EPUB 可提取正文，优先于同书的 PDF/MOBI/AZW3。",
            "files": [best["path"]],
            "kind": "epub",
            "needs_ocr": False,
        }

    text_pdfs = [
        item
        for item in sources
        if item["suffix"] == ".pdf" and item.get("kind") == "text"
    ]
    if text_pdfs:
        best = max(text_pdfs, key=lambda item: (item.get("pages") or 0) - (item.get("weak_pages") or 0))
        return {
            "strategy": "pdf-text",
            "reason": "PDF 有可用文本层；薄弱页再单独 OCR。",
            "files": [best["path"]],
            "kind": "text",
            "needs_ocr": bool(best.get("needs_ocr")),
        }

    htmls = [item for item in sources if item["suffix"] in {".html", ".htm"}]
    if htmls:
        return {
            "strategy": "html",
            "reason": "没有可用 EPUB/文本 PDF，改用 HTML。",
            "files": [item["path"] for item in htmls],
            "kind": "html",
            "needs_ocr": False,
        }

    scanned = [item for item in sources if item["suffix"] == ".pdf"]
    if scanned:
        best = max(scanned, key=lambda item: item.get("pages") or 0)
        return {
            "strategy": "pdf-ocr",
            "reason": "只有扫描 PDF 或文本层不可用，整本 OCR。",
            "files": [best["path"]],
            "kind": best.get("kind") or "scanned",
            "needs_ocr": True,
        }

    kindle = [item for item in sources if item["suffix"] in {".azw3", ".mobi"}]
    if kindle:
        best = next((item for item in kindle if item["suffix"] == ".azw3"), kindle[0])
        return {
            "strategy": "kindle",
            "reason": "仅有 Kindle 格式，经 Pandoc 或 Calibre 抽出正文。",
            "files": [best["path"]],
            "kind": best["suffix"].lstrip("."),
            "needs_ocr": False,
        }

    raise ValueError("没有可用来源")


def _probe_epub(path: Path) -> dict[str, Any]:
    try:
        markdown = extract_epub(path, path.stem)
        return {
            "kind": "epub",
            "chars": len(markdown),
            "needs_ocr": False,
            "extract_ok": True,
        }
    except Exception as exc:
        return {
            "kind": "epub",
            "chars": 0,
            "needs_ocr": False,
            "extract_ok": False,
            "error": str(exc),
        }


def _html_order(item: dict[str, Any]) -> tuple[int, str]:
    name = item["name"].lower()
    if "xu" in name or "序" in name:
        return (0, name)
    if "dao" in name or "导" in name:
        return (1, name)
    return (2, name)
