"""Load the reflowed originals and resolve pack quotations in their source units."""
from __future__ import annotations

import json
import re
from collections import defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path

from .originals_outlines import (
    ANCHOR_CHAPTERS, CAPITAL_PARTS, CAPITAL_VOLUMES, HEADING_FRAGMENTS, NORTH_OPENING, OUTLINES,
)
from .types import Document

_MARKER = re.compile(r"<!-- (page|chapter): (\d+)(?: href: ([^>]+?))? -->")
_SCAN_PAGE = re.compile(r"(?:^|/)page_(\d+)\.html$")
_MD_HEADING = re.compile(r"^#{1,6}(?:\s+|$)")
_SPACES = re.compile(r"\s+")
_CN_CHAPTER = re.compile(r"^第[一二三四五六七八九十]+章")
_BLANK_SCAN = re.compile(r"（(?:本|此)页无(?:可见)?文字内容）|该页扫描件中未识别到任何文字内容（页面为空白，[^）]*）。")
_WIESER_PREFACE_HEADER = r"(?:译\s*者\s*前\s*言|英译本编者序|作\s*者\s*序)"
_PDF_FOLIO = {
    "b03": re.compile(rf"\d{{1,3}}{_WIESER_PREFACE_HEADER}|{_WIESER_PREFACE_HEADER}\s*\d{{1,3}}"),
    "b04": re.compile(r"^\d{1,3}\s*经济发展理论"),
}
_GERMAN_HEADER = re.compile(
    r"^(?:\d{1,3} (?:Erstes|Zweites|Drittes|Viertes|Fünftes|Sechstes|Siebentes) Kapitel[.,](?: Kredit und Kapital\.)?"
    r"|(?:Der Kreislauf d\. Wirtschaft i\. seiner Bedingth\. durch gegeb\. Verhältn\.|"
    r"Das Grundphänomen der wirtschaftlichen Entwicklung\.|Der Unternehmergewinn\.|Der Kapitalzins\.|"
    r"Das Wesen der Wirtschaftskrisen\.|Das Gesamtbild der Volkswirtschaft\.) \d{1,3}) "
)
_EN_LOCATOR = re.compile(r"NV-[\w.-]+")
_EN_NAV = {"Up to table of contents", "Previous section Next section", "Previous section", "Next section"}
_SPACED_TITLES = {"目录", "注释", "引言", "结语", "附录", "致谢"}

Row = tuple[int, str]


@dataclass
class SourceUnit:
    page: int | None = None
    chapter: int | None = None
    href: str = ""
    rows: list[Row] = field(default_factory=list)


def _source_units(path: Path, scan: bool) -> Iterator[SourceUnit]:
    unit = SourceUnit()
    with path.open(encoding="utf-8-sig") as source:
        for line, raw in enumerate(source, 1):
            raw = raw.rstrip("\r\n")
            if not raw.strip() or (line == 1 and raw.startswith("# ")):
                continue
            marker = _MARKER.fullmatch(raw)
            if not marker:
                unit.rows.append((line, raw))
                continue
            if unit.rows:
                yield unit
            label, number, href = marker.groups()
            if label == "page":
                unit = SourceUnit(page=int(number))
            else:
                page = _SCAN_PAGE.search(href or "") if scan else None
                unit = SourceUnit(page=int(page[1]) if page else None, chapter=int(number), href=href or "")
    if unit.rows:
        yield unit


def _plain(raw: str) -> str:
    return _MD_HEADING.sub("", raw.strip(), count=1).strip()


def _title(raw: str) -> str:
    title = _SPACES.sub(" ", _plain(raw))
    compact = title.replace(" ", "")
    return compact if compact in _SPACED_TITLES else title


def _without_space(text: str) -> str:
    return _SPACES.sub("", text)


class _BookWriter:
    def __init__(self, doc: Document):
        self.doc = doc
        self.unit = ""
        self.top_title = ""
        self.fallback = "文件开头"
        self.marks: dict[str, int] = {}

    def at(self, source: SourceUnit) -> None:
        self.marks = {}
        if source.page is not None:
            self.marks["page"] = source.page
        if source.chapter is not None:
            self.marks["chapter"] = source.chapter
        if source.page is not None:
            self.fallback = f"文件页序 {source.page}"
        elif source.chapter is not None:
            self.fallback = f"文件章节序 {source.chapter}"
            self.unit = ""

    def paragraph(self, line: int, text: str, kind: str = "p") -> None:
        text = text.strip()
        if text.startswith("> "):
            kind, text = "quote", text[2:].strip()
        if text:
            self._append(line, text, kind)

    def heading(self, line: int, title: str, level: int = 2, *, indexed: bool = True,
                unit: str | None = None, text: str | None = None) -> None:
        self.unit = unit or title
        if level == 2:
            self.top_title = title
        if indexed:
            self.doc.toc.append({"title": title, "i": len(self.doc.blocks), "level": level})
        self._append(line, text or title, f"h{level}")

    def _append(self, line: int, text: str, kind: str) -> None:
        self.doc.blocks.append({"text": text, "line": line, "kind": kind,
                                "unit": self.unit or self.fallback, **self.marks})


def _paragraphs(writer: _BookWriter, rows: list[Row]) -> None:
    for line, raw in rows:
        writer.paragraph(line, _plain(raw))


def _opening(writer: _BookWriter, rows: list[Row], level: int = 2, *, indexed: bool = True,
             parent: str = "") -> list[Row]:
    """The EPUB title, the export heading and the on-page title may all match."""
    title = _title(rows[0][1])
    end = 1
    while end < len(rows) and _title(rows[end][1]) in ("", title):
        end += 1
    unit = f"{parent} · {title}" if parent else title
    writer.heading(rows[end-1][0], title, level, indexed=indexed, unit=unit)
    return rows[end:]


def _marx_introduction(writer: _BookWriter, source: SourceUnit) -> None:
    for line, raw in _opening(writer, source.rows):
        if _MD_HEADING.match(raw):
            writer.heading(line, _title(raw), 3)
        else:
            writer.paragraph(line, _plain(raw))


def _capital(writer: _BookWriter, source: SourceUnit) -> None:
    rows = source.rows
    chapter = source.chapter
    export = _title(rows[0][1]).removeprefix("马恩全集第四十四卷——")
    body = rows[2:]
    if chapter in CAPITAL_VOLUMES:
        _, volume, name = CAPITAL_VOLUMES[chapter]
        writer.heading(rows[1][0], f"{volume} {name}")
        _paragraphs(writer, body)
        return

    number = _CN_CHAPTER.match(export)
    if number:
        # Part title precedes the real chapter heading and sometimes spans three rows.
        part_length = CAPITAL_PARTS.get(chapter)
        if part_length:
            start = next(i for i, (_, raw) in enumerate(body) if re.fullmatch(r"第[一二三四五六七]+篇", raw.strip()))
            part = body[start:start + part_length]
            _paragraphs(writer, body[:start])
            writer.heading(part[0][0], " ".join(_title(raw) for _, raw in part))
            body = body[start + part_length:]

        start = next(i for i, (_, raw) in enumerate(body[:16]) if _plain(raw).startswith(number[0]))
        _paragraphs(writer, body[:start])
        line, raw = body[start]
        writer.heading(line, export, 3, text=_title(raw))
        _paragraphs(writer, body[start + 1:])
        return

    title = export.removeprefix("卡·马克思")
    if title.startswith("弗·恩格斯 "):
        title = title.removeprefix("弗·恩格斯 ")
    # Preserve genuine title-note numbers and bylines from the original edition.
    names = {_without_space(title.removesuffix("（弗·恩格斯）"))}
    if chapter == 42:
        names.add("说明")
    match = next((i for i, (_, raw) in enumerate(body[:3])
                  if re.sub(r"\[\d+\]$", "", _without_space(_title(raw))) in names), None)
    if match is None:
        writer.heading(rows[1][0], title)
    else:
        line, raw = body[match]
        _paragraphs(writer, body[:match])
        writer.heading(line, title, text=_title(raw))
        body = body[match + 1:]
    _paragraphs(writer, body)


def _lan(writer: _BookWriter, source: SourceUnit) -> None:
    rows = source.rows
    if _plain(rows[0][1]) == "置身事内：中国政府与经济发展":
        rows = rows[1:]
    if not rows or _plain(rows[0][1]) == "Cover":
        return
    if source.chapter in (3, 5, 6):
        _paragraphs(writer, rows)
        return

    title = _title(rows[0][1])
    nested = bool(re.match(r"^第[一二三四五六七八九十]+节", title)) or title in {"结语", "扩展阅读"}
    parent = writer.top_title if nested else ""
    _paragraphs(writer, _opening(writer, rows, 3 if nested else 2, parent=parent))


def _perez(writer: _BookWriter, source: SourceUnit) -> None:
    if _plain(source.rows[0][1]) == "Cover":
        return
    title = _title(source.rows[0][1])
    note = source.chapter == 32  # The note to the conclusion has its own spine item.
    numbered = bool(re.match(r"^\d\d ", title))
    _paragraphs(writer, _opening(writer, source.rows, 3 if numbered or note else 2,
                                  indexed=not note, parent="注释" if note else ""))


def _frey(writer: _BookWriter, source: SourceUnit) -> None:
    rows = source.rows
    first = _plain(rows[0][1])
    if first == "Cover":
        return
    if first == "未知":
        rows = rows[1:]
    if source.chapter == 2:
        _paragraphs(writer, rows)
        return

    title = _title(rows[0][1])
    body = _opening(writer, rows, 3 if _CN_CHAPTER.match(title) else 2)
    if source.chapter == 5 or source.chapter >= 25:
        _paragraphs(writer, body)
        return
    for line, raw in body:
        text = _title(raw) if _MD_HEADING.match(raw) else ""
        if text and not text[0].isdigit():
            writer.heading(line, text, 3, indexed=False, unit=f"{title} · {text}")
        else:
            writer.paragraph(line, _plain(raw))


def _english_paragraphs(writer: _BookWriter, rows: list[Row]) -> None:
    # The reference HTML encoded hard-wrapped lines as separate Markdown paragraphs.
    parts: list[str] = []
    first = 0
    for line, raw in rows:
        text = _plain(raw)
        locator = _EN_LOCATOR.fullmatch(text) or _SPACES.sub(" ", text) in _EN_NAV
        new_paragraph = raw.startswith("    ") or text == "NOTES:" or re.match(r"^\(\d+\)", text)
        if parts and (locator or new_paragraph):
            writer.paragraph(first, " ".join(parts))
            parts.clear()
        if locator:
            continue
        if text == "NOTES:":
            writer.heading(line, "Notes", 3, indexed=False, unit=f"{writer.unit} · Notes", text=text)
            continue
        if not parts:
            first = line
        parts.append(text)
    if parts:
        writer.paragraph(first, " ".join(parts))


def _english_wieser(writer: _BookWriter, source: SourceUnit) -> None:
    rows = source.rows[2:]  # Web-export title and its Markdown copy.
    if source.chapter == 1:
        for line, raw in rows:
            if raw == "ANALYTICAL TABLE OF CONTENTS":
                writer.heading(line, "Analytical Table of Contents", text=raw)
            else:
                writer.paragraph(line, _plain(raw))
        return

    rows = rows[2:]  # Running book and author lines printed by the web template.
    if source.chapter in (2, 3):
        _english_paragraphs(writer, _opening(writer, rows))
        return

    book_line, book_title = rows[0]
    rows = rows[1:]
    part = None
    if rows[0][1].startswith("PART "):
        part = rows[0]
        rows = rows[1:]
    number_line, chapter = rows[0]
    chapter_title = _title(rows[1][1])
    if chapter == "Chapter I":
        writer.heading(book_line, _title(book_title))
    if part and not any(entry["title"] == part[1] for entry in writer.doc.toc):
        writer.heading(part[0], part[1], 3)
    writer.heading(number_line, f"{chapter}. {chapter_title}", 3)
    _english_paragraphs(writer, rows[2:])


def _running_key(text: str) -> str:
    text = _without_space(text).replace("(", "（").replace(")", "）").replace(",", "，")
    return re.sub(r"^\d{1,3}(?=\D)|[\d①②③*]{1,3}$", "", text)


_RUNNING_TITLES = {
    book: {_running_key(title) for heading in OUTLINES[book].values() if book == "b03" or heading.level == 2
           for title in (heading.title, heading.source) if title}
    for book in ("b03", "b04")
}
_RUNNING_TITLES["b04"].update({"经济发展理论", "第三章借贷与资本"})
_RUNNING_AFTER = {"b03": 360, "b04": 142}


def _curated(writer: _BookWriter, source: SourceUnit, book_id: str) -> None:
    headings = OUTLINES[book_id]
    fragments = HEADING_FRAGMENTS.get(book_id, {})
    running = _RUNNING_TITLES.get(book_id, ())
    folio = _PDF_FOLIO.get(book_id)
    for line, raw in source.rows:
        text = _plain(raw)
        if book_id == "b12" and text == f"Page {source.page}":
            continue
        text = _BLANK_SCAN.sub("", text)
        if fragment := fragments.get(line):
            text = text.removeprefix(fragment).strip()

        heading = headings.get(line)
        if book_id == "b06" and line == 86:
            entries = NORTH_OPENING
        else:
            entries = (heading,) if heading else ()
        for entry in entries:
            before, found, after = text.partition(entry.source or entry.title)
            if found:
                writer.paragraph(line, before)
                unit = entry.title
                if entry.level == 3 and book_id == "b03":
                    volume = writer.top_title.split(" ", 1)[0]
                    unit = f"{volume} · {entry.title}"
                if entry.level == 3 and book_id == "b04":
                    unit = writer.unit
                writer.heading(line, entry.title, entry.level, unit=unit)
                text = found + after if entry.before else after

        if book_id == "b12":
            text = _GERMAN_HEADER.sub("", text, count=1)
            text = re.sub(r"<(https?://[^ >]+)>", r"\1", text)
        if running and line > _RUNNING_AFTER[book_id]:
            text = folio.sub("", text)
            if len(text) < 80 and _running_key(text) in running:
                continue
        writer.paragraph(line, text)


def _generic(writer: _BookWriter, source: SourceUnit) -> None:
    for line, raw in source.rows:
        text = _plain(raw)
        if text and _MD_HEADING.match(raw):
            writer.heading(line, _title(raw), 3 if raw.startswith("###") else 2)
        else:
            writer.paragraph(line, text)


_EPUB_LAYOUTS = {"b01": _marx_introduction, "b02": _capital, "b07": _lan,
                 "b08": _perez, "b09": _frey, "b11": _english_wieser}


def _documents(path: Path, book: dict) -> tuple[list[Document], dict[int, str]]:
    book_id = book["id"]
    title = book["title"]
    if title.startswith("《") and title.endswith("》"):
        title = title[1:-1]
    meta = {"book": book_id, "author": book["author"], "ref": bool(book["ref"])}
    docs: list[Document] = []
    hrefs: dict[int, str] = {}
    layout = _EPUB_LAYOUTS.get(book_id, _generic)
    if book_id != "b02":
        docs.append(Document(book_id, title, "book", path, meta=meta))
        writer = _BookWriter(docs[-1])
    for source in _source_units(path, scan=book_id == "b12"):
        if source.chapter is not None:
            hrefs[source.chapter] = source.href
        if book_id == "b02" and source.chapter in CAPITAL_VOLUMES:
            number, volume, subtitle = CAPITAL_VOLUMES[source.chapter]
            docs.append(Document(f"{book_id}-{number}", f"{title} · {volume}", "book", path,
                                 meta={**meta, "volume": number, "volumeTitle": subtitle}))
            writer = _BookWriter(docs[-1])
        writer.at(source)
        if book_id in OUTLINES:
            if book_id == "b12" and source.chapter == 1:
                continue  # The EPUB nav page only repeats the title and scan notice link.
            _curated(writer, source, book_id)
        else:
            layout(writer, source)
    for doc in docs:
        doc.finish()
    return docs, hrefs


def _claims(pack: dict, book_id: str, docs: list[Document], hrefs: dict[int, str]) -> list[dict]:
    if not pack.get("claims"):
        return []
    units: dict[tuple[str, int], list[tuple[str, dict]]] = defaultdict(list)
    for doc in docs:
        for block in doc.blocks:
            for field in ("page", "chapter"):
                if field in block:
                    units[field, block[field]].append((doc.id, block))

    claims = []
    for claim in pack["claims"]:
        anchors = []
        for index, anchor in enumerate(claim.get("anchors", [])):
            anchor_id = f"{book_id}:{claim['id']}:{index}"
            field = "chapter" if "chapter" in anchor else "page"
            original = anchor.get(field)
            marked = units.get((field, original), ())
            if field == "chapter" and anchor.get("href") and hrefs.get(original) != anchor["href"]:
                marked = ()
            locations = _quote_locations(marked, anchor["quote"], field, hrefs)
            corrected = False
            if not locations and anchor_id in ANCHOR_CHAPTERS:
                actual = ANCHOR_CHAPTERS[anchor_id]
                locations = _quote_locations(units.get(("chapter", actual), ()), anchor["quote"], "chapter", hrefs)
                corrected = bool(locations)
            anchors.append({**anchor, "id": anchor_id, "locations": locations, "corrected": corrected})
        claims.append({**claim, "book": book_id, "anchors": anchors})
    return claims


def _quote_locations(blocks: Iterable[tuple[str, dict]], quote: str, field: str, hrefs: dict[int, str]) -> list[dict]:
    if not quote:
        return []
    places = []
    for doc_id, block in blocks:
        text = block["text"]
        at = text.find(quote)
        if at < 0:
            continue
        place = {"doc": doc_id, "i": block["i"], "line": block["line"], "unit": block["unit"],
                 "hash": block["hash"], field: block[field]}
        if field == "chapter" and hrefs.get(block[field]):
            place["href"] = hrefs[block[field]]
        nth = 0
        while at >= 0:
            places.append({**place, "nth": nth})
            at = text.find(quote, at + 1)
            nth += 1
    return places


def build_originals(root: Path, books: list[dict]) -> tuple[list[Document], list[dict]]:
    """Return originals in reading order and claims with verbatim, source-backed locations."""
    root = root.resolve()
    docs: list[Document] = []
    claims: list[dict] = []
    for book in books:
        slug = book["slug"]
        book_docs, hrefs = _documents(root / "work" / slug / "book.md", book)
        docs.extend(book_docs)
        pack_path = root / "output" / slug / "pack.json"
        if pack_path.is_file():
            pack = json.loads(pack_path.read_text(encoding="utf-8-sig"))
            claims.extend(_claims(pack, book["id"], book_docs, hrefs))
    return docs, claims
