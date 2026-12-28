from __future__ import annotations

import re
import unicodedata

PAGE_MARK_RE = re.compile(r"<!--\s*page:\s*(\d+)\s*-->")
CHAPTER_MARK_RE = re.compile(r"<!--\s*chapter:\s*(\d+)[^>]*-->")
HEADING_RE = re.compile(
    r"^(第[一二三四五六七八九十百千零〇两0-9]+[章节篇部回卷]|"
    r"chapter\s+\d+|part\s+\d+|"
    r"[0-9]{1,2}[\.、]\s*\S)",
    re.IGNORECASE,
)
SENTENCE_END_RE = re.compile(r"[。！？!?\.」』”’]$")
PAGE_NUMBER_RE = re.compile(r"^[\divxlcdmIVXLCDM\-—–\s第页共]+$")
GARBAGE_RE = re.compile(r"[\ufffd\u0000-\u0008\u000b\u000c\u000e-\u001f]")


def normalize_ws(text: str) -> str:
    text = text.replace("\u00a0", " ").replace("\u3000", " ")
    text = re.sub(r"[ \t]+", " ", text)
    return text.strip()


def collapse_blank_lines(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return re.sub(r"\n{3,}", "\n\n", text).strip() + "\n"


def readable_ratio(text: str) -> float:
    if not text:
        return 0.0
    good = 0
    for ch in text:
        cat = unicodedata.category(ch)
        if cat[0] in {"L", "N"} or ch.isspace() or cat.startswith("P"):
            good += 1
    return good / max(len(text), 1)


def garbage_ratio(text: str) -> float:
    if not text:
        return 1.0
    bad = len(GARBAGE_RE.findall(text))
    return bad / max(len(text), 1)


def looks_like_heading(line: str) -> bool:
    line = normalize_ws(line)
    if not line or len(line) > 40:
        return False
    return bool(HEADING_RE.match(line))


def looks_like_page_number(line: str) -> bool:
    line = normalize_ws(line)
    return bool(line) and len(line) <= 12 and bool(PAGE_NUMBER_RE.match(line))


def fingerprint_line(line: str) -> str:
    line = normalize_ws(line).lower()
    line = re.sub(r"\d+", "#", line)
    return line


def join_wrapped_lines(lines: list[str]) -> list[str]:
    if not lines:
        return []
    merged: list[str] = [lines[0]]
    for line in lines[1:]:
        prev = merged[-1]
        if (
            prev
            and line
            and not looks_like_heading(prev)
            and not looks_like_heading(line)
            and not SENTENCE_END_RE.search(prev)
            and not prev.endswith(("：", ":", "；", ";"))
        ):
            if _is_cjk(prev[-1]) or _is_cjk(line[0]):
                merged[-1] = prev + line
            else:
                merged[-1] = prev + " " + line
        else:
            merged.append(line)
    return merged


def _is_cjk(ch: str) -> bool:
    return "\u4e00" <= ch <= "\u9fff"
