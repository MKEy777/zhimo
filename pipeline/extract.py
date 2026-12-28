from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pymupdf
from PIL import Image

from pipeline.docling_pdf import docling_available, extract_text_pdf_docling, pdf_engine
from pipeline.ebooks import extract_epub_markdown, extract_html_markdown, extract_kindle_markdown
from pipeline.inspect_source import inspect_file
from pipeline.l0 import write_l0
from pipeline.layout import PageLayout, drop_repeated_headers, render_markdown
from pipeline.maas_ocr import maas_configured, maas_settings, ocr_page_image
from pipeline.paths import book_work_dir
from pipeline.textutil import collapse_blank_lines, join_wrapped_lines, looks_like_heading, normalize_ws

MAAS_RENDER_DPI = 160


def extract_book(
    path: Path,
    force_ocr: bool = False,
    slug: str | None = None,
    title: str | None = None,
) -> dict[str, Any]:
    report = inspect_file(path)
    slug = slug or report["slug"]
    title = title or path.stem
    work = book_work_dir(slug)
    work.mkdir(parents=True, exist_ok=True)
    (work / "inspect.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    suffix = path.suffix.lower()
    if suffix == ".pdf":
        markdown, meta = _extract_pdf(
            path,
            report,
            force_ocr=force_ocr,
            work=work,
        )
    elif suffix == ".epub":
        markdown, method = extract_epub_markdown(path, title)
        meta = {"method": method, "pages": 0}
    elif suffix in {".txt", ".md"}:
        markdown = f"# {title}\n\n" + path.read_text(encoding="utf-8", errors="replace")
        meta = {"method": "text", "pages": 0}
    elif suffix in {".html", ".htm"}:
        markdown, method = extract_html_markdown(path, title)
        meta = {"method": method, "pages": 0}
    elif suffix in {".mobi", ".azw3"}:
        markdown, method = extract_kindle_markdown(path, title)
        meta = {"method": method, "pages": 0}
    else:
        raise ValueError(f"不支持的格式: {suffix}")

    markdown = collapse_blank_lines(markdown)
    md_path = work / "book.md"
    md_path.write_text(markdown, encoding="utf-8")
    meta.update(
        {
            "slug": slug,
            "title": title,
            "source_file": str(path),
            "markdown": str(md_path),
            "chars": len(markdown),
        }
    )
    (work / "extract.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    write_l0(slug)
    return meta


def extract_catalog_book(
    book: dict[str, Any],
    force_ocr: bool = False,
) -> dict[str, Any]:
    chosen = book["chosen"]
    slug = book["slug"]
    title = book["title"]
    files = [Path(item) for item in chosen["files"]]
    work = book_work_dir(slug)
    work.mkdir(parents=True, exist_ok=True)
    (work / "catalog.json").write_text(json.dumps(book, ensure_ascii=False, indent=2), encoding="utf-8")

    if chosen["strategy"] == "html-clean" or chosen["strategy"] == "html":
        from pipeline.epub_extract import extract_html_file

        parts = [f"# {title}", ""]
        for index, path in enumerate(files, start=1):
            parts.append(f"<!-- chapter: {index} href: {path.name} -->")
            parts.append(extract_html_file(path))
            parts.append("")
        markdown = collapse_blank_lines("\n".join(parts))
        meta = {
            "method": chosen["strategy"],
            "pages": 0,
            "slug": slug,
            "title": title,
            "source_file": "; ".join(str(path) for path in files),
            "markdown": str(work / "book.md"),
            "chars": len(markdown),
        }
        (work / "book.md").write_text(markdown, encoding="utf-8")
        (work / "extract.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        write_l0(slug)
        return meta

    return extract_book(
        files[0],
        force_ocr=force_ocr or chosen.get("needs_ocr") and chosen.get("strategy") == "pdf-ocr",
        slug=slug,
        title=title,
    )


def _extract_pdf(
    path: Path,
    report: dict[str, Any],
    force_ocr: bool,
    work: Path,
) -> tuple[str, dict[str, Any]]:
    ocr_pages = set(report.get("force_ocr_pages") or [])
    if force_ocr or report.get("kind") == "scanned":
        ocr_pages = set(range(1, int(report.get("pages") or 0) + 1))

    use_docling = (
        not ocr_pages
        and report.get("kind") == "text"
        and pdf_engine() != "pymupdf"
        and docling_available()
    )
    if use_docling:
        try:
            markdown, _layouts, meta = extract_text_pdf_docling(path, path.stem)
            return markdown, meta
        except Exception as exc:
            if pdf_engine() == "docling":
                raise
            print(f"  Docling 失败，回退 PyMuPDF: {exc}", flush=True)

    page_dir = work / "pages_maas"
    model = maas_settings()["model"]
    if ocr_pages:
        if not maas_configured():
            raise RuntimeError("扫描件 OCR 需要 DTMaaS。请在 .env 中配置 MAAS_API_KEY，模型使用 qwen3.8-flash。")
        page_dir.mkdir(parents=True, exist_ok=True)
    doc = pymupdf.open(path)
    layouts: list[PageLayout] = []
    methods: dict[str, int] = {"text": 0, "ocr": 0}
    usage_total = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
    try:
        total = len(doc)
        for index, page in enumerate(doc, start=1):
            cache = page_dir / f"{index:04d}.json"
            if cache.exists() and index in ocr_pages:
                payload = json.loads(cache.read_text(encoding="utf-8"))
                if payload.get("model") != model:
                    payload = {}
                if payload:
                    layouts.append(
                        PageLayout(
                            page=index,
                            body=payload.get("body") or [],
                            footnotes=payload.get("footnotes") or [],
                            header=payload.get("header"),
                            footer=payload.get("footer"),
                        )
                    )
                    _add_usage(usage_total, payload.get("usage") or {})
                    methods["ocr"] += 1
                    continue
            if index in ocr_pages:
                layout, cache_payload = _ocr_page(page, index)
                cache.write_text(
                    json.dumps(cache_payload, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
                layouts.append(layout)
                _add_usage(usage_total, cache_payload.get("usage") or {})
                methods["ocr"] += 1
                if index == 1 or index % 10 == 0 or index == total:
                    print(f"  OCR {path.name}: {index}/{total} model={model}", flush=True)
            else:
                layouts.append(_text_page(page, index))
                methods["text"] += 1
    finally:
        doc.close()

    layouts = drop_repeated_headers(layouts)
    markdown = render_markdown(layouts, path.stem)
    meta = {
        "method": "pdf",
        "pages": len(layouts),
        "ocr_pages": methods["ocr"],
        "text_pages": methods["text"],
        "ocr_backend": "maas",
        "ocr_model": model,
        "usage": usage_total,
        "forced_ocr": bool(force_ocr or report.get("kind") in {"scanned", "mixed"}),
    }
    return markdown, meta


def _text_page(page: pymupdf.Page, index: int) -> PageLayout:
    data = page.get_text("dict")
    height = float(page.rect.height)
    blocks: list[tuple[float, float, str, float]] = []
    for block in data.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            spans = line.get("spans") or []
            text = normalize_ws("".join(span.get("text", "") for span in spans))
            if not text:
                continue
            y0 = min(span.get("bbox", [0, 0, 0, 0])[1] for span in spans)
            y1 = max(span.get("bbox", [0, 0, 0, 0])[3] for span in spans)
            size = max((float(span.get("size") or 0) for span in spans), default=0.0)
            blocks.append((y0, y1, text, size))
    blocks.sort(key=lambda item: item[0])
    if not blocks:
        return PageLayout(page=index, body=[], footnotes=[])

    sizes = sorted(item[3] for item in blocks if item[3] > 0)
    median_size = sizes[len(sizes) // 2] if sizes else 12.0
    header = None
    footer = None
    body: list[str] = []
    footnotes: list[str] = []
    for y0, y1, text, size in blocks:
        rel_top = y0 / max(height, 1.0)
        rel_bot = y1 / max(height, 1.0)
        if rel_bot <= 0.08:
            header = text
            continue
        if rel_top >= 0.93:
            footer = text
            continue
        if rel_top >= 0.84 and size and size <= median_size * 0.9:
            footnotes.append(text)
            continue
        if looks_like_heading(text) or (size and size >= median_size * 1.25 and len(text) <= 40):
            body.append(text)
        else:
            body.append(text)
    body = join_wrapped_lines(body)
    return PageLayout(page=index, body=body, footnotes=footnotes, header=header, footer=footer)


def _ocr_page(page: pymupdf.Page, index: int) -> tuple[PageLayout, dict[str, Any]]:
    image = _render_page(page, MAAS_RENDER_DPI)
    layout, meta = ocr_page_image(image, index)
    payload = {
        "backend": "maas",
        "model": meta.get("model"),
        "body": layout.body,
        "footnotes": layout.footnotes,
        "header": layout.header,
        "footer": layout.footer,
        "raw_text": meta.get("raw_text"),
        "usage": meta.get("usage") or {},
        "finish_reason": meta.get("finish_reason"),
    }
    return layout, payload


def _render_page(page: pymupdf.Page, dpi: int) -> Image.Image:
    zoom = dpi / 72
    pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
    return Image.frombytes("RGB", (pix.width, pix.height), pix.samples)


def _add_usage(total: dict[str, int], usage: dict[str, Any]) -> None:
    for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
        try:
            total[key] += int(usage.get(key) or 0)
        except (TypeError, ValueError):
            continue
