"""Local phrase matching and cancellable QMD queries. Always return real book positions."""
from __future__ import annotations

import asyncio
import ctypes
import re
import sys
import subprocess
import threading
import time
from pathlib import Path
from urllib.parse import unquote

from pipeline.search import qmd_hits
from pipeline.tools import qmd_models_ready
from .catalog import Catalog
from .types import Document


async def cancellable(request, work):
    """Stop the local QMD process when a search or a tutor preview is dismissed."""
    async def disconnected():
        # FastAPI has already parsed the JSON request. Wait for the ASGI event
        # instead of polling is_disconnected through a buffered middleware stream.
        while True:
            message = await request.receive()
            if message["type"] == "http.disconnect":
                return

    stop = threading.Event()
    task = asyncio.create_task(asyncio.to_thread(work, stop))
    tasks = [task, asyncio.create_task(disconnected())]
    closing = getattr(request.app.state, "closing", None)
    if closing is not None:
        tasks.append(asyncio.create_task(closing.wait()))
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        return task.result() if task in done else None
    finally:
        stop.set()
        for item in tasks:
            if not item.done():
                item.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def _simplify(text: str) -> str:
    """Fold scripts for matching only. Returned quotes always use the printed text."""
    if sys.platform != "win32" or text.isascii():
        return text
    size = len(text.encode("utf-16-le")) // 2 + 1
    result = ctypes.create_unicode_buffer(size)
    mapped = ctypes.windll.kernel32.LCMapStringEx(
        "zh-CN", 0x02000000, text, -1, result, size, None, None, 0
    )
    return result.value.replace("麽", "么") if mapped == size else text


def _search_rows(doc: Document) -> list[str]:
    if not doc.search_text:
        combined = "\x01".join(b["text"] for b in doc.blocks)
        rows = _simplify(combined).split("\x01")
        if len(rows) != len(doc.blocks):
            rows = [_simplify(b["text"]) for b in doc.blocks]
        doc.search_text = rows
    return doc.search_text


def _run(binary, args, cwd, stop: threading.Event):
    if stop.is_set():
        raise InterruptedError()
    started = time.monotonic()
    with subprocess.Popen([*binary, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd,
                          text=True, encoding="utf-8", errors="replace",
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as child:
        while True:
            try:
                stdout, stderr = child.communicate(timeout=0.25)
                break
            except subprocess.TimeoutExpired:
                if stop.is_set() or time.monotonic()-started > 45:
                    child.kill()
                    child.communicate()
                    if stop.is_set():
                        raise InterruptedError()
                    raise TimeoutError("混合检索超时")
        if child.returncode:
            raise RuntimeError("本地 QMD 查询失败")
        return subprocess.CompletedProcess(child.args, child.returncode, stdout, stderr)


def _result(doc: Document, index: int, query: str, *, found: str = "", score: float | None = None):
    block = doc.blocks[index]
    if doc.kind == "term" and not index:
        return dict(doc=doc.id, title=doc.title, kind="term", i=0, unit=doc.meta["author"],
                    text=doc.title+" · "+doc.meta["definition"], line=1, quote="", score=score,
                    exactTerm=any(_simplify(a).casefold()==_simplify(query).casefold() for a in doc.meta["aliases"]),
                    book=doc.meta["book"])
    line = block["text"]
    part = found.strip("… \n")
    match = part if part and part in line else query
    pos = line.find(part) if part and part in line else _search_rows(doc)[index].lower().find(_simplify(query).lower())
    if pos < 0:
        # A QMD snippet can include Markdown table delimiters stripped by the reader.
        # Keep a real contiguous excerpt as the jump target for semantic matches.
        words = re.findall(r"[\u3400-\u9fff]{2,}|[a-zA-Z]{3,}", part)
        match = next((s for s in sorted(words, key=len, reverse=True) if s in line), "")
        pos = line.find(match)
    if not match and doc.kind == "concept" and index == 0 and doc.meta.get("definition"):
        # A title/alias hit opens the concept summary. Show the definition in
        # the search list instead of repeating the first heading of every card.
        line = doc.meta["definition"]
        term = _simplify(query).casefold()
        alias = next((a for a in doc.meta.get("keywords", doc.meta["aliases"]) if _simplify(a).casefold() == term), "")
        if alias and alias != doc.title and alias not in line:
            line = alias + " · " + line
    start = max(0, pos-115)
    unit = block.get("unit") or next((x["title"] for x in reversed(doc.toc) if x["i"] <= index), "")
    return dict(doc=doc.id, title=doc.title, kind=doc.kind, i=index, unit=unit,
                text=line[start:start+480], line=block["line"], quote=line[pos:pos+min(180, len(match))],
                page=block.get("page"), chapter=block.get("chapter"), score=score, book=doc.meta.get("book"))


def _scope(doc: Document, scope: str) -> bool:
    if scope.startswith("doc:"):
        return doc.id == scope[4:]
    if scope.startswith("book:"):
        return doc.kind == "book" and doc.meta.get("book") == scope[5:]
    if scope == "concepts":
        return doc.kind in ("concept", "term")
    if scope == "books":
        return doc.kind == "book" and not doc.meta.get("ref")
    if scope == "readers":
        return doc.kind in ("map", "chapter", "analysis", "method")
    return not doc.meta.get("ref")


def _phrase_hits(catalog: Catalog, query: str, scope: str, limit: int):
    term = _simplify(query).casefold()
    caseless = query.lower() == query.upper()
    matches = []
    for doc in catalog.docs.values():
        if not _scope(doc, scope) or not doc.blocks:
            continue
        title = _simplify(doc.title).casefold()
        exact = title == term or any(term == _simplify(a).casefold() for a in doc.meta.get("aliases", []))
        head = exact or term in title or any(term == _simplify(a).casefold() for a in doc.meta.get("keywords", []))
        if doc.kind == "term" and not scope.startswith("doc:"):
            if head:
                matches.append((-3 if exact else 0, doc, 0))
            elif scope == "concepts" and term in _simplify(doc.meta["definition"]).casefold():
                matches.append((1, doc, 0))
            continue
        indices = []
        if head:
            indices.append(0)
        if head and scope == "concepts":
            matches.append((-2 if exact else -1, doc, 0))
            continue
        for i, text in enumerate(_search_rows(doc)):
            if term in (text if caseless else text.casefold()) and (not indices or i != indices[0]):
                indices.append(i)
                if scope == "concepts" or len(indices) >= limit:
                    break
        for n, i in enumerate(indices):
            priority = -1 if n == 0 and head else n
            matches.append((priority, doc, i))
    if not scope.startswith(("doc:", "book:")):
        matches.sort(key=lambda m: (m[0], {"chapter":0, "concept":1, "book":2, "term":3}.get(m[1].kind, 4)))
    return [_result(d, index, query) for _, d, index in matches[:limit]]


def _combined_chapter(catalog: Catalog, path: Path, line: int):
    """The combined reader reuses the exact chapter texts with short separators."""
    if not path.is_file():
        return None
    lines = path.read_text(encoding="utf8").splitlines()
    heading = next((x for x in reversed(lines[:line]) if x.startswith("# ")), "")
    start = max((n for n, x in enumerate(lines[:line]) if x == heading), default=0)
    title = re.sub(r"^# (?:第[一二三四五六七八九十]+章 )?", "", heading)
    doc = next((d for d in catalog.docs.values() if d.kind == "chapter" and d.title == title), None)
    return ([doc.id], line-start) if doc else None


def _map_hit(catalog: Catalog, hit: dict, query: str, scope: str):
    collection, _, rel = hit["file"].removeprefix("qmd://").partition("/")
    root = {"reader":"output/cross-book", "wiki":"wiki", "books":"work"}.get(collection)
    if not root:
        return None
    path = (catalog.root / root / unquote(rel)).resolve()
    line = int(hit.get("line") or 1)
    ids = catalog.by_path.get(path, [])
    if collection == "reader" and rel == "十书综合精华.md":
        ids, line = _combined_chapter(catalog, path, line) or ([], 1)
    docs = [catalog.docs[i] for i in ids if _scope(catalog.docs[i], scope) and catalog.docs[i].blocks]
    if not docs:
        return None
    doc = min(docs, key=lambda d: max(0, d.blocks[0]["line"]-line, line-d.blocks[-1]["line"]))
    snippet = hit.get("snippet") or ""
    candidates = [b for b in doc.blocks if b["line"] <= line]
    block = candidates[-1] if candidates else doc.blocks[0]
    if snippet and snippet.strip("…") not in block["text"]:
        block = next((b for b in doc.blocks if snippet.strip("…") in b["text"]), block)
    return _result(doc, block["i"], query, found=snippet, score=hit.get("score"))


class Retrieval:
    def __init__(self, catalog: Catalog):
        self.catalog = catalog
        self.lock = threading.Lock()

    def query(self, query: str, limit: int, scope: str, hybrid: bool, stop: threading.Event | None = None) -> dict:
        term = query.strip()
        if not term:
            return dict(hits=[], mode="exact")
        if not hybrid:
            return dict(hits=_phrase_hits(self.catalog, term, scope, limit), mode="exact")
        stop = stop or threading.Event()
        direct = self.catalog.term_index.get(_simplify(term).casefold(), []) if scope in ("all","concepts") else []
        hits = [_result(self.catalog.docs[t], 0, term) for t in dict.fromkeys(direct)]
        seen = {(h["doc"], h["i"]) for h in hits}
        mode = "hybrid"
        try:
            if not (self.catalog.root / ".qmd/index.sqlite").is_file() or not qmd_models_ready()["ready"]:
                raise RuntimeError("本地混合索引或模型尚未就绪")
            # Keep concurrent searches from loading duplicate local language models.
            while not self.lock.acquire(timeout=0.2):
                if stop.is_set():
                    raise InterruptedError()
            try:
                raw = qmd_hits(_simplify(term), max(15, limit), runner=lambda *a, **kw: _run(*a, **kw, stop=stop))
            finally:
                self.lock.release()
            chapters = set()
            for item in raw:
                hit = _map_hit(self.catalog, item, term, scope)
                if hit and hit["kind"] == "chapter":
                    if hit["doc"] in chapters:
                        continue
                    chapters.add(hit["doc"])
                if hit and (hit["doc"], hit["i"]) not in seen:
                    hits.append(hit)
                    seen.add((hit["doc"], hit["i"]))
        except InterruptedError:
            return dict(hits=[], mode="cancelled")
        except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError):
            mode = "fallback"
        if len(hits) < limit:
            for hit in _phrase_hits(self.catalog, term, scope, limit):
                if (hit["doc"], hit["i"]) not in seen:
                    hits.append(hit)
        return dict(hits=hits[:limit], mode=mode)

    def tutor(self, query: str, limit: int = 8, stop: threading.Event | None = None, *, prompt: str = "", doc_id: str = ""):
        # A question referring to a particular term should not be drowned out by
        # all the other concepts in the selected paragraph.
        catalog = self.catalog
        current = catalog.docs.get(doc_id)
        sense = current if current and current.kind == "term" else None
        subject = _simplify(prompt or query).lower()
        terms = sorted({term for term, _ in catalog._aliases if term in subject and
                        (len(term) >= 4 or term in catalog.term_index and term not in ("需要","效用","饱和"))},
                       key=lambda term: (subject.index(term), -len(term)))
        focus = []
        for term in terms:
            if not any(term in existing for existing in focus):
                focus.append(term)
        search = sense.title if sense else " ".join(focus[:3]) if focus else query[:140]
        results = self.query(search, limit, "all", True, stop)["hits"]
        if stop and stop.is_set():
            return []
        # Pair matching concepts with the original passages behind their claims.
        # Use only verbatim text that is still present in the current catalog.
        if not sense and focus:
            choices = [catalog.docs[t] for t in catalog.term_index.get(focus[0], [])]
            book = current.meta.get("book") if current else None
            relevant = [t for t in choices if t.meta["book"] == book]
            if len(relevant) == 1:
                sense = relevant[0]
            elif not book and len(choices) == 1:
                sense = choices[0]
        if sense:
            priority = []
            def add_sense(entry):
                priority.append(_result(entry, 0, entry.title))
                for pos in entry.meta["citations"][:1]:
                    priority.append(_result(catalog.docs[pos["doc"]], pos["i"], pos["quote"]))
            add_sense(sense)
            if any(word in prompt for word in ("对照","比较","区别","其他作者","反驳","对比","分歧")):
                peers = sense.meta["senses"] + [e["to"] for e in sense.meta["links"] if "对照" in e["type"]]
                for peer in list(dict.fromkeys(peers))[:2]:
                    add_sense(catalog.docs[peer])
            for topic in sense.meta["topics"][:1]:
                priority.append(_result(catalog.docs[topic], 0, sense.title))
            if sense.meta["evidence"]:
                key = sense.meta["evidence"][0]
                claim = next(c for c in catalog.claims if c["book"] + ":" + c["id"] == key)
                priority.append(dict(doc=sense.id, i=0, title="命题 · " + claim["topic"], kind="claim",
                                     text=claim["proposition"], unit=sense.meta["author"]))
            unique = {}
            for h in priority + results:
                unique.setdefault((h["doc"], h["i"], h["kind"]), h)
            return list(unique.values())[:limit]
        topics = {hit["doc"] for hit in results[:4] if hit["kind"] == "concept"}
        question = _simplify(search)
        ranking = []
        for claim in catalog.claims:
            score = 4 if topics.intersection(claim["concepts"]) else 0
            if len(claim["topic"]) > 2 and claim["topic"] in question:
                score += 10
            if score:
                for anchor in claim["anchors"]:
                    if anchor["locations"] and anchor["quote"]:
                        ranking.append((score, anchor))
        chosen = {(hit["doc"],hit["i"]) for hit in results[:4]}
        evidence = []
        for _, anchor in sorted(ranking, key=lambda pair: -pair[0]):
            p = anchor["locations"][0]
            key = p["doc"],p["i"]
            doc = catalog.docs[p["doc"]]
            if key not in chosen and anchor["quote"] in doc.blocks[p["i"]]["text"]:
                evidence.append(_result(doc,p["i"],anchor["quote"]))
                chosen.add(key)
            if len(evidence) == 2:
                break
        return (results[:4] + evidence + [hit for hit in results[4:] if (hit["doc"],hit["i"]) not in chosen])[:limit]
