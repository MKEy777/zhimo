from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from pipeline.paths import book_work_dir, l0_project_dir
from pipeline.textutil import CHAPTER_MARK_RE, PAGE_MARK_RE, looks_like_heading

HEADING_LINE_RE = re.compile(r"^(#{1,6})\s+(.+)$")


def write_l0(slug: str) -> dict[str, Any]:
    work = book_work_dir(slug)
    md_path = work / "book.md"
    if not md_path.exists():
        raise FileNotFoundError(f"尚未提取文本: {md_path}")
    markdown = md_path.read_text(encoding="utf-8")
    extract_meta = _read_json(work / "extract.json")
    plain = _plain_text(markdown)
    headings = extract_headings(markdown)
    project = l0_project_dir()
    project.mkdir(parents=True, exist_ok=True)
    txt_path = project / f"{slug}.txt"
    headings_path = project / f"{slug}-headings.md"
    txt_path.write_text(plain, encoding="utf-8")
    headings_path.write_text(_render_headings(headings), encoding="utf-8")
    (work / "l0.txt").write_text(plain, encoding="utf-8")
    (work / "headings.md").write_text(_render_headings(headings), encoding="utf-8")
    entry = {
        "slug": slug,
        "path": extract_meta.get("source_file") or str(md_path),
        "chars": len(plain),
        "headings": len(headings),
        "sample": plain[:1200],
        "markdown": str(md_path),
    }
    _upsert_index(project / "index.json", entry)
    return {
        "slug": slug,
        "txt": str(txt_path),
        "headings": str(headings_path),
        "chars": entry["chars"],
        "heading_count": entry["headings"],
    }


def extract_headings(markdown: str) -> list[tuple[int, str]]:
    headings: list[tuple[int, str]] = []
    seen: set[str] = set()
    for line in markdown.splitlines():
        stripped = line.strip()
        match = HEADING_LINE_RE.match(stripped)
        if match:
            level = len(match.group(1))
            title = match.group(2).strip()
        elif looks_like_heading(stripped):
            level = 2
            title = stripped
        else:
            continue
        key = title.lower()
        if not title or key in seen:
            continue
        seen.add(key)
        headings.append((level, title))
    if headings:
        return headings
    synthetic = []
    marks = list(PAGE_MARK_RE.finditer(markdown)) or list(CHAPTER_MARK_RE.finditer(markdown))
    if not marks:
        return [(1, "全文")]
    step = max(1, len(marks) // 12)
    for index, match in enumerate(marks[::step], start=1):
        synthetic.append((1, f"Section {index} ({match.group(0)})"))
    return synthetic


def _plain_text(markdown: str) -> str:
    lines = []
    for line in markdown.splitlines():
        if PAGE_MARK_RE.search(line) or CHAPTER_MARK_RE.search(line):
            continue
        lines.append(line)
    return "\n".join(lines).strip() + "\n"


def _render_headings(headings: list[tuple[int, str]]) -> str:
    rows = []
    for level, title in headings:
        indent = "  " * max(level - 1, 0)
        rows.append(f"{indent}- {title}")
    return "\n".join(rows) + "\n"


def _upsert_index(path: Path, entry: dict[str, Any]) -> None:
    items: list[dict[str, Any]] = []
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                items = [item for item in loaded if item.get("slug") != entry["slug"]]
        except json.JSONDecodeError:
            items = []
    items.append(entry)
    items.sort(key=lambda item: str(item.get("slug") or ""))
    path.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")


def _read_json(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))
