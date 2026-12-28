from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BOOKS_DIR = ROOT / "books"
WORK_DIR = ROOT / "work"
OUTPUT_DIR = ROOT / "output"
WIKI_DIR = ROOT / "wiki"
MODELS_DIR = ROOT / "models"
DOCLING_MODELS_DIR = MODELS_DIR / "docling"
VENDOR_DIR = ROOT / "vendor"
READING_PIPELINE_DIR = VENDOR_DIR / "reading-pipeline"
BOOK_TO_SKILL_DIR = VENDOR_DIR / "book-to-skill"
QMD_DIR = ROOT / ".qmd"
SCRATCH_DIR = WORK_DIR / "scratch"
L0_PROJECT = "political-economy"

SUPPORTED_SUFFIXES = {".pdf", ".epub", ".txt", ".md", ".html", ".htm", ".mobi", ".azw3"}


def slugify(name: str) -> str:
    stem = Path(name).stem.strip()
    cleaned = []
    for ch in stem:
        if ch.isalnum() or ch in {"-", "_"} or "\u4e00" <= ch <= "\u9fff":
            cleaned.append(ch)
        elif ch.isspace() or ch in {".", ",", "，", "。", ":", "："}:
            cleaned.append("-")
    slug = "".join(cleaned).strip("-")
    while "--" in slug:
        slug = slug.replace("--", "-")
    return slug or "book"


def book_work_dir(slug: str) -> Path:
    return WORK_DIR / slug


def book_output_dir(slug: str) -> Path:
    return OUTPUT_DIR / slug


def l0_project_dir() -> Path:
    return WORK_DIR / "scratch" / L0_PROJECT
