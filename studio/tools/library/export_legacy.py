"""One-time, read-only bridge from the local 2.1 Catalog to Studio."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile


STUDIO = Path(__file__).resolve().parents[2]
PRIMARY_BOOKS = tuple(f"b{i:02}" for i in range(1, 11))
KINDS = {"p": "p", "h2": "h2", "h3": "h3", "h4": "h3",
         "blockquote": "quote", "ol": "list", "ul": "list", "table": "table"}
QUOTED = re.compile(r'「([^」\n]+)」|“([^”\n]+)”|『([^』\n]+)』')
PAREN = re.compile(r"^\s*[（(]([^）)\n]{1,100})[）)]")
VOLUME = re.compile(r"第([一二三])(?:卷|册)")
SECTION = re.compile(r"第[一二三四五六七八九十百]+章")
TITLE = re.compile(r"《[^》\n]+》")
LOOKUP_ONLY = {"需要", "生产", "社会", "个人", "具体", "抽象"}
CONTEXT_REQUIRED = {"效用", "饱和", "稀缺", "剩余价值", "资本", "劳动", "市场", "价格",
                    "利息", "地租", "利润", "成本", "工资", "交换", "生产关系"}
IGNORED_RUN = re.compile(r"《[^》\n]+》|〔注[:：][^〕]+〕|\[\d{1,3}\]|\$[^$\n]+\$")
SENTENCE_END = re.compile(r"[。？！；!?;\n]")
COMPARISON = re.compile(r"两边|两者|双方|分别|各自|两种|两套|一边|相比|两人")
PATH = re.compile(r"(?:[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|file://|/home/[^/]+/)", re.I)

# Selected paraphrases in the introductory pages, paired with the legacy
# proposition's own primary passage. Exact reader quotations are handled below.
CURATED = {
    "ch00": {
        "在烤炉旁边。": ["b02:c5:0"],
        "在顾客家里。": ["b03:c5:0"],
        "两人都在谈「价值」。": ["b02:c5:0", "b03:c5:0"],
    },
    "ch01": {
        "马克思把人们在生产中形成的这类关系": ["b01:c2:0"],
        "马克思把不同时代的生产都具有的共同点": ["b01:c6:0"],
        "马克思在《导言》第 2 节提醒我们": ["b01:c8:0"],
        "马克思在《导言》第 3 节说的": ["b01:c9:0", "b01:c9:1"],
        "这就是为什么，种地的历史更早": ["b01:c10:0"],
        "这个例子借用了维塞尔": ["b03:c15:0"],
        "工具和资本。": ["b01:c6:0", "b01:c8:0", "b01:c9:0"],
        "为什么《资本论》从商品讲起？": ["b02:c2:1"],
        "研究和讲解的顺序。": ["b02:c3:0", "b02:c3:1"],
        "共同使用机器的假设。": ["b03:c15:0"],
    },
    "ch13": {
        "把归属理解成": ["b03:c19:1"],
        "把自然价值读成市价": ["b03:c16:0"],
        "把 r、β、α 读成": ["b05:c12:1"],
        "把“无限积累原则”当成": ["b05:c6:0", "b05:c7:0", "b05:c4:0"],
    },
}


def utf16(text):
    return len(text.encode("utf-16-le")) // 2


def stable_id(prefix, *parts):
    key = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return prefix + sha256(key).hexdigest()[:24]


def occurrences(text, quote):
    at = text.find(quote)
    while at >= 0:
        yield at
        at = text.find(quote, at + 1)


def source_label(block):
    unit = block["unit"]
    page = f"文件页序 {block['page']}" if "page" in block else ""
    return " · ".join(dict.fromkeys(x for x in (unit, page) if x))


class Evidence:
    def __init__(self, catalog, documents):
        self.catalog = catalog
        self.documents = documents
        self.items = {}
        self.by_location = {}
        self.reader_counts = Counter()
        self.stats = Counter()

    def add(self, source_id, block_index, at, quote, key=None):
        doc = self.documents[source_id]
        block = doc.blocks[block_index]
        if not quote or not block["text"].startswith(quote, at):
            raise ValueError(f"引文无法精确定位 {source_id}:{block_index}")
        offset = utf16(block["text"][:at])
        location = (source_id, block_index, offset, quote)
        if key is None and location in self.by_location:
            return self.by_location[location]
        key = key or stable_id("quote-", *location)
        unit = source_label(block)
        label = doc.title if not unit else f"{doc.title} · {unit}"
        result = dict(id=key, bookId=doc.meta["book"], label=label, quote=quote,
                      sourceId=source_id, block=block_index, offset=offset)
        if key in self.items and self.items[key] != result:
            raise ValueError(f"引文编号冲突 {key}")
        self.items[key] = result
        self.by_location.setdefault(location, key)
        return key

    def from_catalog(self, location, quote, key=None):
        doc = self.documents[location["doc"]]
        block = doc.blocks[location["i"]]
        if any(block[field] != location[field] for field in ("hash", "line", "unit")):
            raise ValueError(f"原版锚点已变动 {doc.id}:{block['i']}")
        hits = list(occurrences(block["text"], quote))
        return self.add(doc.id, block["i"], hits[location["nth"]], quote, key)

    def load_claims(self):
        for claim in self.catalog.claims:
            if claim["book"] not in PRIMARY_BOOKS:
                continue
            self.stats["propositions"] += 1
            for anchor in claim["anchors"]:
                self.stats["propositionAnchors"] += 1
                if not anchor["locations"]:
                    self.stats["unresolvedPropositionAnchors"] += 1
                if len(anchor["locations"]) > 1:
                    self.stats["multiLocationPropositionAnchors"] += 1
                for i, location in enumerate(anchor["locations"]):
                    key = anchor["id"] if i == 0 else f"{anchor['id']}:{i}"
                    self.from_catalog(location, anchor["quote"], key)
                    self.stats["propositionLocations"] += 1

    def match_reader(self, text, kind, chapter_id, cues):
        if kind not in {"p", "quote"}:
            return []
        refs = []
        candidates = [(next(g for g in m.groups() if g), m.start(), m.end())
                      for m in QUOTED.finditer(text)]
        if kind == "quote":
            candidates.insert(0, (text, 0, len(text)))
        for quote, start, end in candidates:
            tail = PAREN.match(text[end:])
            locator = tail[1] if tail else ""
            books = cues.books_in(locator)
            volume = VOLUME.search(locator)
            if volume and not books and chapter_id in {"ch01", "ch02", "ch03"}:
                books = {"b02"}  # The introduction defines bare Capital volume references.
            section = SECTION.search(locator)
            local = cues.local_books(text, start, end)
            # Short labels also appear in examples and invented dialogue. Only
            # seek them in an explicitly named work or author's local context.
            if len(quote) < 12:
                books = books or local
                if len(quote) < 4 or not books:
                    continue
            for variation in dict.fromkeys([quote, quote.rstrip("。！？；，、")]):
                if not variation:
                    continue
                matches = []
                for doc in self.documents.values():
                    if books and doc.meta["book"] not in books:
                        continue
                    if volume and doc.meta["book"] == "b02" and doc.id != "b02-" + str("一二三".index(volume[1]) + 1):
                        continue
                    for block in doc.blocks:
                        if section and doc.meta["book"] == "b02" and section[0] not in block["unit"]:
                            continue
                        if block.get("footnote") and len(variation) < 12:
                            continue
                        matches.extend((doc.id, block["i"], at)
                                       for at in occurrences(block["text"], variation))
                if len(matches) > 1 and not books and len(local) == 1:
                    attributed = [m for m in matches if self.documents[m[0]].meta["book"] in local]
                    if attributed:
                        matches = attributed
                if len(matches) == 1:
                    refs.append(self.add(*matches[0], variation))
                    self.stats["readerQuoteMatches"] += 1
                    break
                if matches:
                    self.stats["ambiguousReaderQuoteCandidates"] += 1
                    break
        for marker, ids in CURATED.get(chapter_id, {}).items():
            if marker in text:
                if any(key not in self.items for key in ids):
                    raise ValueError(f"导读依据不完整 {chapter_id}")
                refs.extend(ids)
                self.stats["curatedReaderBlocks"] += 1
        unique = list(dict.fromkeys(refs))
        if unique:
            self.reader_counts[chapter_id] += 1
        return unique


class SourceCues:
    def __init__(self, books):
        self.names = defaultdict(set)
        for book in books:
            key = book["id"]
            for author in book["author"].split("、"):
                self.names[author].add(key)
            title = book["title"]
            names = re.findall(r"《[^》]+》", title) or [f"《{title}》"]
            if key == "b01":
                names.extend(["《导言》", "《序言》"])
            for name in names:
                self.names[name].add(key)
        self.pattern = re.compile("|".join(re.escape(s) for s in sorted(self.names, key=len, reverse=True)))

    def books_in(self, text):
        return {book for m in self.pattern.finditer(text) for book in self.names[m[0]]}

    def local_books(self, text, start, end):
        before = text[:start]
        left = SENTENCE_END.split(before)[-1]
        right = SENTENCE_END.split(text[end:], maxsplit=1)[0]
        if COMPARISON.search(left + right):
            return set()
        clause = re.split(r"[，、：]", left)[-1]
        local = self.books_in(clause)
        if local:
            return local
        qualifiers = re.match(r"^(?:一词)?(?:在|按|据|对|依照)\s*", right)
        if qualifiers:
            cue = self.pattern.match(right, qualifiers.end())
            if cue:
                return self.names[cue[0]]
        return self.books_in(left + right)


class Terminology:
    def __init__(self, terms, cues):
        self.cues = cues
        self.aliases = defaultdict(list)
        patterns = []
        for term in terms:
            for alias in dict.fromkeys([term["title"], *term["aliases"]]):
                name = alias.strip().lower()
                if not 2 <= len(name) <= 50 or term["title"] in LOOKUP_ONLY or name in LOOKUP_ONLY:
                    continue
                if name != term["title"].lower() and re.fullmatch(r"[\u3400-\u9fff]{2}", name):
                    continue
                self.aliases[name].append(term)
        for name in sorted(self.aliases, key=len, reverse=True):
            # Latin aliases must be whole words. Chinese headwords may be
            # adjacent to Chinese prose, with exclusions for known compounds.
            prefix = r"(?<![^\W\u3400-\u9fff])" if name[0].isascii() and name[0].isalnum() else ""
            suffix = r"(?![^\W\u3400-\u9fff])" if name[-1].isascii() and name[-1].isalnum() else ""
            if name == "资本":
                suffix = r"(?!家|论|主义)"
            patterns.append(prefix + re.escape(name) + suffix)
        self.pattern = re.compile("|".join(patterns) or r"(?!)", re.I)

    def match(self, text, scope, seen):
        marks = []
        ignored = list(IGNORED_RUN.finditer(text))
        for match in self.pattern.finditer(text):
            start, end = match.span()
            if any(m.start() < end and m.end() > start for m in ignored):
                continue
            options = self.aliases.get(match[0].lower(), ())
            explicit = self.cues.local_books(text, start, end)
            candidates = [term for term in options if term["bookId"] in explicit]
            if not candidates:
                contextual = len(scope) == 1 and not explicit
                candidates = [term for term in options if
                              (term["title"] not in CONTEXT_REQUIRED or contextual or len(options) > 1)
                              and (term["bookId"] in scope or len(match[0]) >= 4 or len(options) > 1)]
            ids = list(dict.fromkeys(term["id"] for term in candidates))
            key = tuple(sorted(ids))
            if not key or key in seen or all((i,) in seen for i in key):
                continue
            marks.append({"from": utf16(text[:start]), "to": utf16(text[:end]), "ids": ids})
            seen.add(key)
        return marks


def chapter_blocks(doc, evidence, terminology):
    lines = doc.path.read_text(encoding="utf-8-sig").splitlines()
    result = []
    seen = set()
    occurrences_by_text = Counter()
    scope = set(doc.meta["books"])
    for i, block in enumerate(doc.blocks):
        kind = KINDS[block["kind"]]
        text = block["text"].strip()
        if not text:
            continue
        if kind in ("h2", "h3"):
            seen.clear()
        ordinal = occurrences_by_text[kind, text]
        occurrences_by_text[kind, text] += 1
        result.append(dict(
            id=stable_id(doc.id + "-", kind, text, ordinal), kind=kind, text=text,
            terms=terminology.match(text, scope, seen) if kind in ("p", "quote") else [],
            citations=evidence.match_reader(text, kind, doc.id, terminology.cues),
        ))
        # The plain text mirrors the Catalog's Markdown renderer. Keep raw
        # structure only where it conveys layout or math.
        line_end = doc.blocks[i+1]["line"] - 1 if i + 1 < len(doc.blocks) else len(lines)
        if kind in ("table", "list") or (kind == "p" and re.search(r"\$\$|(?<!\\)\$[^$\n]+\$", text)):
            result[-1]["markdown"] = "\n".join(lines[block["line"] - 1:line_end]).strip()
    return result


def export(catalog):
    main = [book for book in catalog.books if book["id"] in PRIMARY_BOOKS]
    if tuple(book["id"] for book in main) != PRIMARY_BOOKS:
        raise ValueError("书库缺少原定十书")
    books = [{k: book[k] for k in ("id", "title", "author")} for book in main]
    documents = {key: catalog.docs[key] for book in main for key in book["docs"]}
    evidence = Evidence(catalog, documents)
    evidence.load_claims()
    concepts = []
    for term in catalog.terms:
        meta = term.meta
        if meta["book"] not in PRIMARY_BOOKS:
            continue
        refs = [evidence.from_catalog(place, place["quote"]) for place in meta["citations"]]
        if not refs:
            raise ValueError(f"词义缺少已核实的原著依据 {term.id}")
        concepts.append(dict(id=term.id, title=term.title, bookId=meta["book"],
                             aliases=[a for a in meta["aliases"] if a != term.title],
                             definition=meta["definition"], example=meta["example"],
                             distinction=meta["distinction"], citations=list(dict.fromkeys(refs)),
                             links=meta["links"]))
    if len(concepts) != 180 or catalog.lexicon_problems:
        raise ValueError("词库不符合 180 个已核实词义的迁入基线")
    terminology = Terminology(concepts, SourceCues(books))
    chapters = [dict(id=doc.id, title=doc.title, blocks=chapter_blocks(doc, evidence, terminology))
                for doc in (catalog.docs[f"ch{i:02}"] for i in range(14))]
    sources = [dict(id=doc.id, title=doc.title, bookId=doc.meta["book"],
                    blocks=[dict(text=b["text"], label=source_label(b)) for b in doc.blocks])
               for doc in documents.values()]
    group = dict(id="economics", title="政治经济学十书", sample=False, books=books,
                 description="从价值、资本和制度出发，沿十三章读本理解十本政治经济学著作。",
                 chapters=chapters, concepts=concepts, citations=evidence.items)
    counts = Counter(ref["sourceId"] for ref in evidence.items.values())
    term_citations = {key for term in concepts for key in term["citations"]}
    blocks = [block for chapter in chapters for block in chapter["blocks"]]
    term_books = {term["id"]: term["bookId"] for term in concepts}
    report = dict(
        books=len(books), chapters=len(chapters), readerBlocks=len(blocks), terms=len(concepts),
        sourceDocuments=len(sources), sourceBlocks=sum(len(s["blocks"]) for s in sources),
        totalCitations=len(evidence.items), termCitations=len(term_citations),
        citationsBySource={key: counts[key] for key in documents},
        readerBlocksWithCitations={ch["id"]: evidence.reader_counts[ch["id"]] for ch in chapters},
        readerTermMarks=sum(len(b["terms"]) for b in blocks),
        readerDisambiguationMarks=sum(len(m["ids"]) > 1 for b in blocks for m in b["terms"]),
        termLinks=sum(len(t["links"]) for t in concepts),
        crossBookLinks=sum(t["bookId"] != term_books[link["to"]] for t in concepts for link in t["links"]),
        **evidence.stats,
    )
    return [dict(group=group, sources=sources)], report


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n"
    if PATH.search(raw.replace("\\\\", "\\")):
        raise ValueError("迁入数据含本机绝对路径")
    with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        stream.write(raw.encode("utf-8"))
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="Local 2.1 project root")
    args = parser.parse_args()
    root = args.source.resolve()
    sys.path.insert(0, str(root))
    from reader.backend.catalog import Catalog

    # No cache folder and no backend start. Catalog reads the existing source,
    # study definitions and packs, without touching the study state database.
    bundles, stats = export(Catalog(root))
    write_json(STUDIO / ".local" / "legacy.json", bundles)
    write_json(STUDIO / ".runtime" / "library" / "migration-stats.json", stats)
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    main()
