from __future__ import annotations

import html
import zipfile
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote
from xml.etree import ElementTree as ET

from pipeline.textutil import collapse_blank_lines, looks_like_heading, normalize_ws

HTML_SUFFIXES = {".xhtml", ".html", ".htm", ".xml"}
SKIP_NAMES = {"nav.xhtml", "toc.xhtml", "toc.ncx"}


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self._skip = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"script", "style"}:
            self._skip = True
        if tag in {"p", "div", "br", "h1", "h2", "h3", "h4", "li", "tr"}:
            self.parts.append("\n")
        if tag in {"h1", "h2", "h3"}:
            self.parts.append("## ")

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style"}:
            self._skip = False
        if tag in {"p", "div", "h1", "h2", "h3", "h4", "li"}:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._skip:
            self.parts.append(data)

    def text(self) -> str:
        return html.unescape("".join(self.parts))


def extract_html_bytes(raw: bytes) -> str:
    parser = _TextExtractor()
    parser.feed(raw.decode("utf-8", errors="replace"))
    return collapse_blank_lines(parser.text())


def extract_html_file(path: Path) -> str:
    return extract_html_bytes(path.read_bytes())


def extract_epub(path: Path, title: str) -> str:
    with zipfile.ZipFile(path) as zf:
        names = set(zf.namelist())
        try:
            opf_path = _find_opf(zf)
            spine_hrefs = _spine_hrefs(zf, opf_path, names)
        except Exception:
            spine_hrefs = []
        if not spine_hrefs:
            spine_hrefs = _fallback_html_names(names)
        markdown = _render_epub_chapters(zf, names, spine_hrefs, title)
        if len(markdown) < 800:
            markdown = _render_epub_chapters(zf, names, _fallback_html_names(names), title)
        if len(markdown) < 200:
            raise ValueError(f"EPUB 未能提取正文: {path}")
    return markdown


def _render_epub_chapters(
    zf: zipfile.ZipFile, names: set[str], hrefs: list[str], title: str
) -> str:
    chunks = [f"# {title}", ""]
    used = 0
    for index, href in enumerate(hrefs, start=1):
        resolved = _resolve_href(href, names)
        if not resolved:
            continue
        text = extract_html_bytes(zf.read(resolved))
        if not text.strip():
            continue
        used += 1
        chunks.append(f"<!-- chapter: {index} href: {resolved} -->")
        for line in text.splitlines():
            line = normalize_ws(line)
            if not line:
                chunks.append("")
                continue
            if looks_like_heading(line) and not line.startswith("#"):
                chunks.append(f"## {line}")
            else:
                chunks.append(line)
        chunks.append("")
    if used == 0:
        return ""
    return collapse_blank_lines("\n".join(chunks))


def _find_opf(zf: zipfile.ZipFile) -> str:
    container = zf.read("META-INF/container.xml")
    root = ET.fromstring(container)
    for node in root.iter():
        if node.tag.endswith("rootfile") and node.attrib.get("full-path"):
            return node.attrib["full-path"]
    raise ValueError("EPUB 缺少 rootfile")


def _spine_hrefs(zf: zipfile.ZipFile, opf_path: str, names: set[str]) -> list[str]:
    root = ET.fromstring(zf.read(opf_path))
    manifest: dict[str, str] = {}
    for item in root.iter():
        if item.tag.endswith("item") and item.attrib.get("id") and item.attrib.get("href"):
            manifest[item.attrib["id"]] = item.attrib["href"]
    base = str(Path(opf_path).parent).replace("\\", "/")
    if base == ".":
        base = ""
    hrefs: list[str] = []
    for itemref in root.iter():
        if not itemref.tag.endswith("itemref"):
            continue
        href = manifest.get(itemref.attrib.get("idref") or "")
        if not href:
            continue
        full = f"{base}/{href}" if base else href
        hrefs.append(unquote(full.lstrip("/")))
    return hrefs


def _resolve_href(href: str, names: set[str]) -> str | None:
    candidates = [href, unquote(href)]
    stem_candidates = []
    for item in list(candidates):
        if Path(item).suffix.lower() not in HTML_SUFFIXES:
            stem_candidates.extend([item + ".xhtml", item + ".html", item + ".htm"])
    candidates.extend(stem_candidates)
    for item in candidates:
        normalized = item.replace("\\", "/").lstrip("/")
        if normalized in names:
            return normalized
    href_name = Path(href).name
    for name in names:
        if Path(name).name == href_name or Path(name).stem == href_name:
            if Path(name).suffix.lower() in HTML_SUFFIXES:
                return name
    return None


def _fallback_html_names(names: set[str]) -> list[str]:
    html_names = [
        name
        for name in names
        if Path(name).suffix.lower() in {".xhtml", ".html", ".htm"}
        and Path(name).name.lower() not in SKIP_NAMES
        and not name.startswith("META-INF/")
    ]
    return sorted(html_names)
