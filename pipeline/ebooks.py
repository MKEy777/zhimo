from __future__ import annotations

import subprocess
import sys
from pathlib import Path

from pipeline.epub_extract import extract_epub, extract_html_file
from pipeline.paths import BOOK_TO_SKILL_DIR
from pipeline.textutil import collapse_blank_lines
from pipeline.tools import which_ebook_convert, which_pandoc


def extract_epub_markdown(path: Path, title: str) -> tuple[str, str]:
    errors: list[str] = []
    try:
        markdown = extract_epub(path, title)
        if len(markdown) >= 800:
            return markdown, "epub"
        errors.append(f"local epub chars={len(markdown)}")
    except Exception as exc:
        errors.append(f"local epub: {exc}")

    text = _book_to_skill_epub(path)
    if text and len(text) >= 200:
        return f"# {title}\n\n{text}", "epub-book-to-skill"

    pandoc_text = pandoc_to_markdown(path)
    if pandoc_text and len(pandoc_text) >= 200:
        return f"# {title}\n\n{pandoc_text}", "epub-pandoc"

    raise ValueError(f"EPUB 未能提取正文: {path} ({'; '.join(errors)})")


def extract_html_markdown(path: Path, title: str) -> tuple[str, str]:
    text = extract_html_file(path)
    if len(text) >= 200:
        return f"# {title}\n\n{text}", "html"
    pandoc_text = pandoc_to_markdown(path)
    if pandoc_text:
        return f"# {title}\n\n{pandoc_text}", "html-pandoc"
    return f"# {title}\n\n{text}", "html"


def extract_kindle_markdown(path: Path, title: str) -> tuple[str, str]:
    pandoc_text = pandoc_to_markdown(path)
    if pandoc_text and len(pandoc_text) >= 200:
        return f"# {title}\n\n{pandoc_text}", "kindle-pandoc"

    converted = _ebook_convert_text(path)
    if converted and len(converted) >= 200:
        return f"# {title}\n\n{converted}", "kindle-calibre"

    skill_text = _book_to_skill_kindle(path)
    if skill_text and len(skill_text) >= 200:
        return f"# {title}\n\n{skill_text}", "kindle-book-to-skill"

    raise RuntimeError(
        f"{path.name} 需要 Pandoc 或 Calibre ebook-convert 才能抽出 MOBI/AZW3 正文。"
    )


def pandoc_to_markdown(path: Path) -> str | None:
    pandoc = which_pandoc()
    if not pandoc:
        return None
    try:
        result = subprocess.run(
            [pandoc, str(path), "-t", "markdown", "--wrap=none"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    text = collapse_blank_lines(result.stdout or "")
    return text if text.strip() else None


def _book_to_skill_epub(path: Path) -> str | None:
    _ensure_book_to_skill_path()
    try:
        from book_to_skill.parsers.epub import extract_with_ebooklib, extract_with_zipfile
    except ImportError:
        return None
    text = extract_with_ebooklib(str(path))
    if text and text.strip():
        return text
    return extract_with_zipfile(str(path))


def _book_to_skill_kindle(path: Path) -> str | None:
    _ensure_book_to_skill_path()
    try:
        from book_to_skill.parsers.calibre import extract_with_ebook_convert
    except ImportError:
        return None
    try:
        return extract_with_ebook_convert(str(path))
    except Exception:
        return None


def _ebook_convert_text(path: Path) -> str | None:
    binary = which_ebook_convert()
    if not binary:
        return None
    out = path.with_suffix(".pipeline.txt")
    try:
        result = subprocess.run(
            [binary, str(path), str(out)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            check=False,
        )
        if result.returncode != 0 or not out.exists():
            return None
        return out.read_text(encoding="utf-8", errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return None
    finally:
        if out.exists():
            out.unlink()


def _ensure_book_to_skill_path() -> None:
    root = str(BOOK_TO_SKILL_DIR)
    if root not in sys.path:
        sys.path.insert(0, root)
