from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from pipeline.layout import PageLayout
from pipeline.paths import DOCLING_MODELS_DIR
from pipeline.textutil import collapse_blank_lines, looks_like_heading, normalize_ws

_CONVERTER = None


def pdf_engine() -> str:
    return (os.environ.get("PIPELINE_PDF_ENGINE") or "auto").strip().lower() or "auto"


def docling_available() -> bool:
    if pdf_engine() == "pymupdf":
        return False
    try:
        import docling  # noqa: F401
    except ImportError:
        return False
    return DOCLING_MODELS_DIR.is_dir()


def extract_text_pdf_docling(path: Path, title: str) -> tuple[str, list[PageLayout], dict[str, Any]]:
    converter = _converter()
    result = converter.convert(str(path))
    document = result.document
    page_numbers = sorted(int(page_no) for page_no in (document.pages or {}))
    if not page_numbers:
        markdown = document.export_to_markdown(
            page_break_placeholder="<!-- page-break -->",
            escape_underscores=False,
        )
        layouts = _layouts_from_breaks(markdown)
    else:
        layouts = []
        for page_no in page_numbers:
            page_md = document.export_to_markdown(
                page_no=page_no,
                escape_underscores=False,
            )
            layouts.append(_layout_from_markdown(page_no, page_md))
    markdown = _render_docling_markdown(layouts, title)
    meta = {
        "method": "pdf-docling",
        "pages": len(layouts),
        "ocr_pages": 0,
        "text_pages": len(layouts),
        "pdf_engine": "docling",
    }
    return markdown, layouts, meta


def _converter():
    global _CONVERTER
    if _CONVERTER is not None:
        return _CONVERTER
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption

    options = PdfPipelineOptions()
    options.do_ocr = False
    options.do_table_structure = True
    options.do_code_enrichment = False
    options.do_formula_enrichment = False
    options.do_picture_classification = False
    if DOCLING_MODELS_DIR.is_dir():
        options.artifacts_path = str(DOCLING_MODELS_DIR)
    _CONVERTER = DocumentConverter(
        format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=options)}
    )
    return _CONVERTER


def _layout_from_markdown(page_no: int, markdown: str) -> PageLayout:
    body: list[str] = []
    for raw in (markdown or "").splitlines():
        line = normalize_ws(raw.lstrip("#").strip() if raw.startswith("#") else raw)
        if not line or line == "<!-- image -->":
            continue
        body.append(line)
    return PageLayout(page=page_no, body=body, footnotes=[])


def _layouts_from_breaks(markdown: str) -> list[PageLayout]:
    parts = (markdown or "").split("<!-- page-break -->")
    layouts = []
    for index, part in enumerate(parts, start=1):
        layouts.append(_layout_from_markdown(index, part))
    return layouts or [PageLayout(page=1, body=[], footnotes=[])]


def _render_docling_markdown(layouts: list[PageLayout], title: str) -> str:
    chunks = [f"# {title}", ""]
    for page in layouts:
        chunks.append(f"<!-- page: {page.page} -->")
        for line in page.body:
            if looks_like_heading(line):
                chunks.extend(["", f"## {line}", ""])
            else:
                chunks.append(line)
                chunks.append("")
    return collapse_blank_lines("\n".join(chunks))
