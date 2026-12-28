from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import yaml

from pipeline.paths import OUTPUT_DIR, QMD_DIR, ROOT, WIKI_DIR, WORK_DIR
from pipeline.tools import which_qmd

BOOKS_MASK = "**/book.md"
WIKI_MASK = "**/*.md"
READER_MASK = "十书综合精华.md,reader/0[0-9]-*.md,reader/1[0-3]-*.md"
CONCEPT_PREFIX = "qmd://wiki/02_Wiki/concepts/"
EMBED_TIMEOUTS = (30, 60, 120, 0)
COLLECTION_NAME = re.compile(r"^([^\s]+) \(qmd://\1/\)", re.MULTILINE)
EMBED_EXPIRED = re.compile(r"Session expired|exceeded max duration|timed out", re.IGNORECASE)


def qmd_index(embed: bool = False) -> dict[str, Any]:
    binary = _qmd()
    _run(binary, ["init"], cwd=ROOT)
    collections = _run(binary, ["collection", "list"], cwd=ROOT)
    listed = set(COLLECTION_NAME.findall(collections.stdout))
    reader_dir = OUTPUT_DIR / "cross-book"
    for name, path, mask in (
        ("books", WORK_DIR, BOOKS_MASK),
        ("wiki", WIKI_DIR, WIKI_MASK),
        ("reader", reader_dir, READER_MASK),
    ):
        if path.is_dir() and name not in listed:
            _run(binary, ["collection", "add", str(path), "--name", name, "--mask", mask], cwd=ROOT)

    update = _run(binary, ["update"], cwd=ROOT)
    if reader_dir.is_dir():
        _verify_reader(binary, reader_dir)
    payload = {
        "updated": True,
        "update_stdout": update.stdout[-2000:],
        "embedded": False,
    }
    if embed:
        payload["status"], payload["embed_stdout"] = _embed(binary)
        payload["embedded"] = True
    else:
        payload["status"] = _run(binary, ["status"], cwd=ROOT).stdout
    QMD_DIR.mkdir(parents=True, exist_ok=True)
    (QMD_DIR / "last-index.json").write_text(
        json.dumps({"embed": embed, "ok": True}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return payload


def _verify_reader(binary: list[str], reader_dir: Path) -> None:
    expected = {
        path.relative_to(reader_dir).as_posix()
        for mask in READER_MASK.split(",")
        for path in reader_dir.glob(mask)
        if path.is_file()
    }
    files = _run(binary, ["ls", "reader"], cwd=ROOT).stdout
    indexed = {line.split("qmd://reader/", 1)[1] for line in files.splitlines() if "qmd://reader/" in line}
    missing = sorted(expected - indexed)
    extra = sorted(indexed - expected)
    if missing or extra:
        raise RuntimeError(f"qmd reader 集合与读本目录不符。缺少 {missing}，多出 {extra}。")


def _embed(binary: list[str]) -> tuple[str, str]:
    for attempt, timeout in enumerate(EMBED_TIMEOUTS):
        args = ["embed", "--timeout", str(timeout)]
        result = _run(binary, args, cwd=ROOT, check=False)
        output = result.stdout + result.stderr
        busy = "Another embed process is already running" in output
        expired = EMBED_EXPIRED.search(output) is not None
        if result.returncode and not (busy or expired):
            _raise_qmd_error(args, result)

        status = _run(binary, ["status"], cwd=ROOT).stdout
        documents = re.search(r"^\s*Total:\s+(\d+) files indexed\s*$", status, re.MULTILINE)
        if not documents:
            raise RuntimeError("无法从 qmd status 确认索引文件数。")
        pending = re.search(r"^\s*Pending:\s+(\d+) need embedding\b", status, re.MULTILINE)
        pending_count = int(pending.group(1)) if pending else 0
        if not pending_count and result.returncode == 0 and not busy:
            if int(documents.group(1)) and not re.search(r"Vectors:\s+[1-9]\d* embedded", status):
                raise RuntimeError("qmd 索引有文档，但未检测到已生成的向量。")
            return status, output[-2000:]

        if attempt == len(EMBED_TIMEOUTS) - 1:
            if result.returncode or busy:
                _raise_qmd_error(args, result)
            raise RuntimeError(f"qmd embed 后仍有 {pending_count} 项等待向量化。\n{output[-1600:]}")

        next_timeout = EMBED_TIMEOUTS[attempt + 1]
        timeout_label = f"{next_timeout} 分钟" if next_timeout else "不限制时长"
        print(f"qmd embed 尚未确认完成，剩余 {pending_count} 项。重试时限为 {timeout_label}。", file=sys.stderr)
        if busy:
            time.sleep(5)


def qmd_search(query: str, limit: int = 8, *, lex: bool = False) -> str:
    if not query.strip():
        raise ValueError("检索词不能为空。")
    if limit < 1:
        raise ValueError("搜索结果数必须大于 0。")

    binary = _qmd()
    if lex:
        args = ["search", "-n", str(limit), "--format", "cli", "--", query]
        result = _run(binary, args, cwd=ROOT)
        return result.stdout + result.stderr

    # Search a wider pool so a long book and its notes cannot crowd out the reader.
    hits = qmd_hits(query, limit, binary=binary)
    if not hits:
        return "未找到匹配结果。"
    return "\n\n".join(
        f"{hit['file']}:{hit['line']} {hit['docid']}\n"
        f"{hit.get('title', '')} · QMD {hit['score']:.0%}\n{hit['snippet']}" for hit in hits
    )


def qmd_hits(query: str, limit: int = 8, *, binary=None, runner=None) -> list[dict]:
    """Return the same localized passages as the CLI for the reader and tutor."""
    if not query.strip() or limit < 1:
        raise ValueError("请输入检索词和正数条目上限。")
    args = ["query", "-n", str(max(limit, 20)), "--format", "json", "--", query]
    result = (runner or _run)(binary or _qmd(), args, cwd=ROOT)
    try:
        hits = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"qmd query 未返回可解析的结果。{result.stderr[-500:]}") from error
    if not hits:
        return []
    selected = _select_hits(hits, query, limit)
    chapter = next((hit["file"] for hit in selected if hit["file"].startswith("qmd://reader/reader/")), "")
    concept = next((hit for hit in selected if hit["file"].startswith(CONCEPT_PREFIX)), {})
    chapter_text = _local_document(chapter)
    topic = concept.get("title", "")
    return [_locate_hit(hit, query, chapter_text, topic) for hit in selected]


def _select_hits(hits: list[dict], query: str, limit: int) -> list[dict]:
    """Lead with a chapter, a concept and its source when all three are available."""
    if limit < 3:
        return hits[:limit]
    reader = [hit for hit in hits if hit["file"].startswith("qmd://reader/")]
    concepts = [hit for hit in hits if hit["file"].startswith(CONCEPT_PREFIX)]
    books = [hit for hit in hits if hit["file"].startswith("qmd://books/")]
    # Prefer an explicit alias over incidental mentions in other concept pages.
    metadata = {hit["file"]: _concept_metadata(hit["file"]) for hit in concepts}
    concepts.sort(key=lambda hit: query not in (metadata[hit["file"]].get("aliases") or []))
    if books and books[0].get("line", 1) == 1 and concepts:
        sources = metadata[concepts[0]["file"]].get("sources") or []
        cited = {
            f"qmd://books/{item['book']}/book.md"
            for item in sources if isinstance(item, dict) and "book" in item
        }
        books.sort(key=lambda hit: hit["file"] not in cited)
    lead = reader[:1] + concepts[:1] + books[:1]
    return (lead + [hit for hit in hits if hit not in lead])[:limit]


def _local_document(uri: str) -> str:
    collection, _, relative = uri.removeprefix("qmd://").partition("/")
    roots = {"reader": OUTPUT_DIR / "cross-book", "wiki": WIKI_DIR, "books": WORK_DIR}
    root = roots.get(collection)
    if root is None:
        return ""
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()) or not path.is_file():
        return ""
    return path.read_text(encoding="utf-8")


def _concept_metadata(uri: str) -> dict:
    text = _local_document(uri)
    if not text.startswith("---\n"):
        return {}
    try:
        metadata = yaml.safe_load(text[4:].partition("\n---\n")[0])
    except yaml.YAMLError:
        return {}
    return metadata if isinstance(metadata, dict) else {}


def _locate_hit(hit: dict, query: str, chapter: str, topic: str) -> dict:
    uri = hit["file"]
    number = hit.get("line", 1)
    snippet = hit.get("snippet", "").strip()
    # QMD can fall back to line 1 for unsegmented Chinese queries. Locate a
    # passage within the retrieved document, keeping the original line number.
    if re.search(r"[\u4e00-\u9fff]", query):
        text = _local_document(uri)
        if text:
            words = re.sub("为什么|怎么|如何|是否|什么", " ", query)
            pairs = set(re.findall(r"(?=([\u4e00-\u9fff]{2}))", words))
            passage = None
            if uri.startswith("qmd://books/"):
                passage = _source_passage(uri, text, query, pairs, chapter, topic)
            number, snippet = passage or _passage(text, query, pairs)
    return dict(hit, line=number, snippet=snippet)


def _source_passage(
    uri: str, text: str, query: str, pairs: set[str], chapter: str, topic: str
) -> tuple[int, str] | None:
    # A reader citation can locate a traditional Chinese original even when the
    # simplified Chinese query shares no characters with the relevant sentence.
    slug = uri.split("/")[-2]
    pack_path = OUTPUT_DIR / slug / "pack.json"
    if Path(slug).name != slug or not pack_path.is_file():
        return None
    try:
        pack = json.loads(pack_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    if not isinstance(pack, dict) or pack.get("status") != "ready" or pack.get("book_id") != slug:
        return None
    matches = []
    exact = query in text
    for claim in pack.get("claims") or []:
        if not isinstance(claim, dict):
            continue
        for anchor in claim.get("anchors") or []:
            quote = anchor.get("quote") if isinstance(anchor, dict) else None
            if not isinstance(quote, str) or not quote or (exact and query not in quote):
                continue
            overlap = sum(pair in quote for pair in pairs)
            cited = quote in chapter and any(pair in claim.get("proposition", "") for pair in pairs)
            if query in quote or cited or overlap >= 2:
                rank = (query in quote, overlap, claim.get("topic") == topic, cited)
                matches.append((rank, quote))
    for _, quote in sorted(matches, key=lambda item: item[0], reverse=True):
        pos = text.find(quote)
        if pos >= 0:
            return text.count("\n", 0, pos) + 1, quote
    return None


def _passage(text: str, query: str, pairs: set[str]) -> tuple[int, str]:
    body = text
    if text.startswith("---\n"):
        body = text.partition("\n---\n")[2] or text
    offset = text.count("\n", 0, len(text) - len(body))
    best_score = -1
    best = (1, "")
    matched_heading = False
    for number, line in enumerate(body.splitlines(), offset + 1):
        line = line.strip()
        if line.startswith("#"):
            matched_heading = query in line
            continue
        if not line or line.startswith(("<!--", "| ---", "```", "- 待补")):
            continue
        pos = line.find(query)
        if matched_heading or pos >= 0:
            return number, _excerpt(line, max(0, pos))
        positions = [line.find(pair) for pair in pairs if pair in line]
        if len(positions) > best_score:
            best_score = len(positions)
            best = number, _excerpt(line, min(positions, default=0))
    return best


def _excerpt(line: str, pos: int) -> str:
    start = max(0, pos - 55)
    end = start + 180
    prefix = "…" if start else ""
    suffix = "…" if end < len(line) else ""
    return prefix + line[start:end] + suffix


def _qmd() -> list[str]:
    binary = which_qmd()
    if not binary:
        raise RuntimeError("未找到 qmd。请先安装 @tobilu/qmd。")
    shim = Path(binary)
    if shim.suffix.lower() != ".cmd":
        return [binary]

    # Run the npm launcher directly so cmd.exe cannot reinterpret quotes or query text.
    launcher = shim.parent / "node_modules" / "@tobilu" / "qmd" / "bin" / "qmd"
    node = shim.with_name("node.exe")
    node_binary = str(node) if node.is_file() else shutil.which("node.exe")
    if not launcher.is_file() or not node_binary:
        raise RuntimeError(f"无法加载 qmd 的 npm 启动器或 Node.js。检测到 {binary}。")
    return [node_binary, str(launcher)]


def _run(
    binary: list[str],
    args: list[str],
    cwd: Path,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        [*binary, *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if check and result.returncode != 0:
        _raise_qmd_error(args, result)
    return result


def _raise_qmd_error(args: list[str], result: subprocess.CompletedProcess[str]) -> None:
    output = (result.stderr or result.stdout).strip()[-1600:]
    raise RuntimeError(f"qmd {args[0]} 失败，退出码 {result.returncode}。\n{output}")
