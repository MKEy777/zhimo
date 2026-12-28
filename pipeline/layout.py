from __future__ import annotations

from collections import Counter
from dataclasses import dataclass

from pipeline.textutil import (
    fingerprint_line,
    looks_like_heading,
    looks_like_page_number,
)


@dataclass
class PageLayout:
    page: int
    body: list[str]
    footnotes: list[str]
    header: str | None = None
    footer: str | None = None


def drop_repeated_headers(pages: list[PageLayout]) -> list[PageLayout]:
    headers = Counter(
        fingerprint_line(page.header) for page in pages if page.header
    )
    footers = Counter(
        fingerprint_line(page.footer) for page in pages if page.footer
    )
    threshold = max(2, int(len(pages) * 0.4))
    cleaned: list[PageLayout] = []
    for page in pages:
        header = page.header
        footer = page.footer
        if header and (
            looks_like_page_number(header)
            or headers[fingerprint_line(header)] >= threshold
        ):
            header = None
        if footer and (
            looks_like_page_number(footer)
            or footers[fingerprint_line(footer)] >= threshold
        ):
            footer = None
        body = list(page.body)
        if header and body and fingerprint_line(body[0]) == fingerprint_line(header):
            body = body[1:]
        cleaned.append(
            PageLayout(
                page=page.page,
                body=body,
                footnotes=page.footnotes,
                header=header,
                footer=footer,
            )
        )
    return cleaned


def render_markdown(pages: list[PageLayout], title: str) -> str:
    chunks = [f"# {title}", ""]
    pending = ""
    for page in pages:
        chunks.append(f"<!-- page: {page.page} -->")
        body = list(page.body)
        if pending:
            if body:
                body[0] = pending + body[0]
            else:
                body = [pending]
            pending = ""
        if body and not _ends_sentence(body[-1]) and not looks_like_heading(body[-1]):
            pending = body[-1]
            body = body[:-1]
        for line in body:
            if looks_like_heading(line):
                chunks.extend(["", f"## {line}", ""])
            else:
                chunks.append(line)
                chunks.append("")
        if page.footnotes:
            chunks.append("")
            for note in page.footnotes:
                chunks.append(f"> 脚注: {note}")
            chunks.append("")
    if pending:
        chunks.append(pending)
        chunks.append("")
    return "\n".join(chunks).strip() + "\n"


def _ends_sentence(text: str) -> bool:
    return bool(text) and text[-1] in "。！？!?」』”’."
