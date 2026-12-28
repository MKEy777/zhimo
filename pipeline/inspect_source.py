from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pymupdf

from pipeline.paths import BOOKS_DIR, SUPPORTED_SUFFIXES, book_work_dir, slugify
from pipeline.textutil import garbage_ratio, readable_ratio

MIN_CHARS_PER_PAGE = 40
MIN_READABLE_RATIO = 0.72
MAX_GARBAGE_RATIO = 0.04
SCANNED_PAGE_RATIO = 0.45


def list_source_files(books_dir: Path | None = None) -> list[Path]:
    root = books_dir or BOOKS_DIR
    if not root.exists():
        return []
    files = [
        path
        for path in sorted(root.rglob("*"))
        if path.is_file() and path.suffix.lower() in SUPPORTED_SUFFIXES
    ]
    return files


def inspect_file(path: Path) -> dict[str, Any]:
    suffix = path.suffix.lower()
    report: dict[str, Any] = {
        "source_file": str(path),
        "filename": path.name,
        "slug": slugify(path.name),
        "suffix": suffix,
        "kind": "unknown",
        "pages": 0,
        "needs_ocr": False,
        "force_ocr_pages": [],
        "warnings": [],
    }
    if suffix == ".pdf":
        report.update(_inspect_pdf(path))
    elif suffix == ".epub":
        report.update({"kind": "epub", "needs_ocr": False, "pages": 0})
    elif suffix in {".txt", ".md"}:
        text = path.read_text(encoding="utf-8", errors="replace")
        report.update(
            {
                "kind": "text",
                "needs_ocr": False,
                "chars": len(text),
                "readable_ratio": round(readable_ratio(text), 4),
            }
        )
        if readable_ratio(text) < MIN_READABLE_RATIO:
            report["warnings"].append("文本可读性偏低，请检查编码。")
    elif suffix in {".html", ".htm"}:
        text = path.read_text(encoding="utf-8", errors="replace")
        report.update({"kind": "html", "needs_ocr": False, "chars": len(text)})
    elif suffix in {".mobi", ".azw3"}:
        report.update({"kind": suffix.lstrip("."), "needs_ocr": False, "pages": 0})
    else:
        report["warnings"].append(f"不支持的格式: {suffix}")
    return report


def _inspect_pdf(path: Path) -> dict[str, Any]:
    doc = pymupdf.open(path)
    pages: list[dict[str, Any]] = []
    weak_pages: list[int] = []
    try:
        for index, page in enumerate(doc, start=1):
            text = page.get_text("text") or ""
            chars = len(text.strip())
            images = page.get_images(full=True)
            image_area = _image_coverage(page)
            readable = readable_ratio(text)
            garbage = garbage_ratio(text)
            weak = (
                chars < MIN_CHARS_PER_PAGE
                or readable < MIN_READABLE_RATIO
                or garbage > MAX_GARBAGE_RATIO
            )
            if weak:
                weak_pages.append(index)
            pages.append(
                {
                    "page": index,
                    "chars": chars,
                    "images": len(images),
                    "image_coverage": round(image_area, 4),
                    "readable_ratio": round(readable, 4),
                    "garbage_ratio": round(garbage, 4),
                    "weak_text_layer": weak,
                }
            )
    finally:
        doc.close()

    page_count = len(pages)
    weak_ratio = (len(weak_pages) / page_count) if page_count else 1.0
    if page_count == 0:
        kind = "empty"
        needs_ocr = False
    elif weak_ratio >= SCANNED_PAGE_RATIO:
        kind = "scanned" if weak_ratio >= 0.85 else "mixed"
        needs_ocr = True
    else:
        kind = "text"
        needs_ocr = bool(weak_pages)

    warnings: list[str] = []
    if kind in {"scanned", "mixed"}:
        warnings.append("文本层不足或疑似乱码，将走 OCR 路径。")
    elif weak_pages:
        warnings.append("部分页面文本层薄弱，这些页将单独 OCR。")

    return {
        "kind": kind,
        "pages": page_count,
        "needs_ocr": needs_ocr,
        "force_ocr_pages": weak_pages,
        "weak_page_ratio": round(weak_ratio, 4),
        "page_reports": pages,
        "warnings": warnings,
    }


def _image_coverage(page: pymupdf.Page) -> float:
    rect = page.rect
    page_area = max(rect.width * rect.height, 1.0)
    covered = 0.0
    for info in page.get_image_info():
        bbox = info.get("bbox")
        if not bbox:
            continue
        x0, y0, x1, y1 = bbox
        covered += max(0.0, x1 - x0) * max(0.0, y1 - y0)
    return min(covered / page_area, 1.0)


def inspect_all(books_dir: Path | None = None) -> list[dict[str, Any]]:
    reports = [inspect_file(path) for path in list_source_files(books_dir)]
    for report in reports:
        work = book_work_dir(report["slug"])
        work.mkdir(parents=True, exist_ok=True)
        (work / "inspect.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    return reports
