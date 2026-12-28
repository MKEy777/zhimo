from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from pipeline.l0 import write_l0
from pipeline.l1 import write_l1
from pipeline.paths import OUTPUT_DIR, book_output_dir, book_work_dir
from pipeline.schemas import empty_pack
from pipeline.textutil import CHAPTER_MARK_RE, PAGE_MARK_RE, looks_like_heading
from pipeline.wiki import init_wiki, write_l2_stub

MAX_CHUNK_CHARS = 6000


def prepare_book(slug: str) -> dict[str, Any]:
    work = book_work_dir(slug)
    md_path = work / "book.md"
    if not md_path.exists():
        raise FileNotFoundError(f"尚未提取文本: {md_path}")
    markdown = md_path.read_text(encoding="utf-8")
    extract_meta = _read_json(work / "extract.json")
    title = extract_meta.get("title") or slug
    chunks = split_chunks(markdown)
    chunk_dir = work / "chunks"
    chunk_dir.mkdir(parents=True, exist_ok=True)
    for old in chunk_dir.glob("*.md"):
        old.unlink()
    manifest = []
    for index, chunk in enumerate(chunks, start=1):
        name = f"{index:03d}.md"
        (chunk_dir / name).write_text(chunk["text"], encoding="utf-8")
        manifest.append(
            {
                "id": f"{index:03d}",
                "file": f"chunks/{name}",
                "pages": chunk["pages"],
                "chars": len(chunk["text"]),
                "heading": chunk["heading"],
            }
        )
    (work / "chunks.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    out = book_output_dir(slug)
    out.mkdir(parents=True, exist_ok=True)
    pack_path = out / "pack.json"
    if not pack_path.exists():
        pack = empty_pack(slug, title, extract_meta.get("source_file", ""))
        pack_path.write_text(json.dumps(pack, ensure_ascii=False, indent=2), encoding="utf-8")
    l0_meta = write_l0(slug)
    init_wiki()
    l1_meta = write_l1(slug)
    l2_path = write_l2_stub(slug, title)
    brief = _distill_brief(slug, title, manifest, l1_meta, l2_path)
    (work / "DISTILL.md").write_text(brief, encoding="utf-8")
    pack_status = "pending"
    if pack_path.exists():
        pack_status = str(_read_json(pack_path).get("status") or "pending")
    readme = out / "README.md"
    if pack_status != "ready" or not readme.exists():
        readme.write_text(
            f"# {title}\n\n先阅读 `work/{slug}/DISTILL.md` 与 `work/{slug}/book.md`，再按 `docs/distill-conventions.md` 填写 `pack.json`、`explain.md` 和 L2 读书笔记。\n",
            encoding="utf-8",
        )
    return {
        "slug": slug,
        "chunks": len(manifest),
        "pack": str(pack_path),
        "l0_chars": l0_meta["chars"],
        "l1_depth": l1_meta.get("recommended_depth"),
        "l2": str(l2_path),
    }


def split_chunks(markdown: str) -> list[dict[str, Any]]:
    units = _split_units(markdown)
    chunks: list[dict[str, Any]] = []
    buf: list[str] = []
    buf_pages: list[int] = []
    heading = ""
    size = 0

    def flush() -> None:
        nonlocal buf, buf_pages, size
        if not buf:
            return
        chunks.append(
            {
                "text": "".join(buf).strip() + "\n",
                "pages": buf_pages[:],
                "heading": heading,
            }
        )
        buf = []
        buf_pages = []
        size = 0

    for unit_no, text in units:
        for piece_text in _split_long_text(text, MAX_CHUNK_CHARS):
            page_heading = _first_heading(piece_text) or heading
            if buf and (
                size + len(piece_text) > MAX_CHUNK_CHARS
                or (page_heading and page_heading != heading and size > 1200)
            ):
                flush()
            heading = page_heading or heading
            marker = ""
            if unit_no and PAGE_MARK_RE.search(markdown):
                marker = f"<!-- page: {unit_no} -->\n"
            elif unit_no:
                marker = f"<!-- chapter: {unit_no} -->\n"
            piece = marker + piece_text.strip() + "\n\n"
            buf.append(piece)
            if unit_no:
                buf_pages.append(unit_no)
            size += len(piece)
    flush()
    if not chunks:
        chunks.append({"text": markdown, "pages": [], "heading": ""})
    return chunks


def _split_units(markdown: str) -> list[tuple[int, str]]:
    if PAGE_MARK_RE.search(markdown):
        return _split_by_mark(markdown, PAGE_MARK_RE)
    if CHAPTER_MARK_RE.search(markdown):
        return _split_by_mark(markdown, CHAPTER_MARK_RE)
    return [(0, markdown)]


def _split_by_mark(markdown: str, pattern) -> list[tuple[int, str]]:
    matches = list(pattern.finditer(markdown))
    units: list[tuple[int, str]] = []
    if matches[0].start() > 0:
        preface = markdown[: matches[0].start()].strip()
        if preface:
            units.append((0, preface))
    for index, match in enumerate(matches):
        start = match.end()
        end = matches[index + 1].start() if index + 1 < len(matches) else len(markdown)
        units.append((int(match.group(1)), markdown[start:end]))
    return units


def _split_long_text(text: str, limit: int) -> list[str]:
    text = text.strip()
    if len(text) <= limit:
        return [text] if text else []
    parts: list[str] = []
    buf: list[str] = []
    size = 0
    for para in text.split("\n"):
        addition = para + "\n"
        if buf and size + len(addition) > limit:
            parts.append("".join(buf).strip())
            buf = []
            size = 0
        buf.append(addition)
        size += len(addition)
    if buf:
        parts.append("".join(buf).strip())
    return [part for part in parts if part]


def _first_heading(text: str) -> str:
    for line in text.splitlines():
        stripped = line.strip().lstrip("#").strip()
        if looks_like_heading(stripped) or line.startswith("## "):
            return stripped
    return ""


def _distill_brief(
    slug: str,
    title: str,
    manifest: list[dict[str, Any]],
    l1_meta: dict[str, Any] | None = None,
    l2_path: Any = None,
) -> str:
    chunk_lines = "\n".join(
        f"- `{item['file']}`  pages={item['pages']}  heading={item['heading'] or '-'}"
        for item in manifest
    )
    depth = (l1_meta or {}).get("recommended_depth") or "L2-full"
    skip = ", ".join((l1_meta or {}).get("skip_chapters") or []) or "-"
    l2 = str(l2_path) if l2_path else f"wiki/01_Raw/reading-notes/"
    return f"""# 蒸馏任务：{title}

book_id: `{slug}`

## 链路

L0 抽取 → L1 问题匹配 → L2 读书笔记 → L3 概念页 → L3.5 跨书综合。

## 输入

- 全文：`work/{slug}/book.md`
- L0：`work/scratch/political-economy/{slug}.txt` 与 `{slug}-headings.md`
- L1：`work/{slug}/relevance.json`（建议深度 `{depth}`，可跳过：{skip}）
- 分块：
{chunk_lines}

## 输出

1. 填写 `output/{slug}/pack.json`，并写 `output/{slug}/explain.md`。
2. 按 reading-pipeline 模板完成 L2：`{l2}`
3. 把可复用概念写入 `wiki/02_Wiki/concepts/`
4. 多书对照写入 `wiki/02_Wiki/cross-book/` 与 `output/cross-book/`

## 规则

写法以 `docs/distill-conventions.md` 和样例 `output/01_马克思_政治经济学批判_序言与导言/pack.json` 为准。

1. 每条命题必须带来源锚点：PDF 用页码，EPUB / HTML 用 chapter；锚点里写不超过 100 字的 `quote`。
2. claim 必须包含 `topic`、`proposition`、`premises`、`argument`、`scope`、`counter`、`voice`。
3. `voice` 只取 `author` / `reported` / `gloss`。
4. `topic` 用稳定短名，供跨书对比，不用章节标题。
5. 不要用训练记忆补全书中没有的细节。L1 标成可跳过的章节，若含总命题仍要读。
6. L2 按模板写满，概念名与 `concepts_to_promote` 一致。
7. L3 必须同时写 Convergence / Divergence / Synthesis；分歧保留，不强行合并。
"""


def _read_json(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def list_prepared_slugs() -> list[str]:
    if not OUTPUT_DIR.exists():
        return []
    return sorted(
        path.name
        for path in OUTPUT_DIR.iterdir()
        if path.is_dir() and (path / "pack.json").exists()
    )
