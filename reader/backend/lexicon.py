"""Compile independent, source-bound senses without changing course IDs or reading order."""
from __future__ import annotations

from collections import defaultdict
import json
from pathlib import Path
import re

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .types import Document
from .study import load_study


class Relation(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    type: str = Field(min_length=1, max_length=40)
    to: str


class Entry(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, str_min_length=1)
    id: str = Field(pattern=r"^t[0-9]{2}-[a-z0-9-]+$")
    title: str
    aliases: list[str]
    topics: list[str] = Field(min_length=1)
    definition: str
    example: str
    distinction: str
    question: str
    answer: str
    evidence: list[str] = Field(min_length=1)
    links: list[Relation]


# A contrast connects readings of the same question, without implying synonymy.
COMPARISONS = [
    ("t02-social-time", "t03-marginal", "计量尺度对照"),
    ("t02-exchange-value", "t03-exchange-value", "对照"),
    ("t02-value", "t03-value", "对照"),
    ("t02-use-value", "t03-use-value", "对照"),
]

# These claims explain a term but their quoted sentence isn't the direct definition.
# Keep them out of the term's literal citation list.
RELATED_CLAIMS = {
    "t02-use-value": ["b02:c4","b02:c35"], "t02-exchange-value": ["b02:c4"],
    "t02-value-substance": ["b02:c4"], "t02-concrete-labor": ["b02:c35"],
    "t02-abstract-labor": ["b02:c35"], "t02-dual-character": ["b02:c35"],
    "t02-individual-time": ["b02:c5"], "t02-productivity": ["b02:c5"],
    "t02-necessary-time": ["b02:c11"], "t03-saturation": ["b03:c3"],
    "t02-equivalent-form": ["b02:c4"], "t02-relative-value-form": ["b02:c4"],
    "t02-universal-equivalent": ["b02:c7"], "t02-price-standard": ["b02:c7"],
    "t02-price": ["b02:c7"], "t02-simple-circulation": ["b02:c36"],
    "t02-organic-composition": ["b02:c26"], "t02-accumulation": ["b02:c15"],
    "t02-extra-surplus-value": ["b02:c11"], "t02-surplus-labor-time": ["b02:c10","b02:c11"],
    "t02-money-circuit": ["b02:c19","b02:c40"], "t02-productive-circuit": ["b02:c40"],
    "t02-commodity-circuit": ["b02:c40"], "t02-production-time": ["b02:c20"],
    "t02-working-period": ["b02:c21"], "t02-value-and-material-replacement": ["b02:c22"],
    "t02-cost-price": ["b02:c24"], "t02-profit-rate": ["b02:c26"],
    "t02-interest": ["b02:c28"], "t02-credit": ["b02:c29"],
    "t02-market-value": ["b02:c25"], "t02-market-price": ["b02:c25"],
    "t02-income-capitalization": ["b02:c29"], "t02-differential-rent-two": ["b02:c48"],
    "t03-scarcity": ["b03:c5"], "t03-saturation-scale": ["b03:c2","b03:c4"],
    "t03-surplus-value": ["b03:c10"],
}


def _resolve(catalog, book, key):
    """Resolve against the live book. An ambiguous fragment never silently picks occurrence 1."""
    doc_id, sep, quote = key.partition("|")
    if not sep:
        anchor = catalog.anchors.get(key)
        if not anchor or not key.startswith(book + ":"):
            return []
        quote = anchor["quote"]
        return [dict(p, quote=quote) for p in anchor["locations"]
                if quote and quote in catalog.docs[p["doc"]].blocks[p["i"]]["text"]]
    doc = catalog.docs.get(doc_id)
    if not doc or doc.kind != "book" or doc.meta["book"] != book or not quote:
        return []
    matches = [b for b in doc.blocks if quote in b["text"]]
    if len(matches) != 1 or matches[0]["text"].count(quote) != 1:
        return []
    block = matches[0]
    fields = {k: block[k] for k in ("i", "line", "hash", "unit", "page", "chapter") if k in block}
    return [dict(fields, doc=doc_id, quote=quote, nth=0)]


def _compile(catalog, entry, path, book, problems):
    doc = Document(entry.id, entry.title, "term", path)
    topic = catalog.docs[entry.topics[0]]
    quotes, claims = [], []
    for key in entry.evidence:
        matches = _resolve(catalog, book["id"], key)
        if not matches:
            problems.append(f"{entry.id} · 原文待重新定位 {key[:45]}")
            continue
        if "|" not in key:
            claims.append(key.rsplit(":", 1)[0])
        quotes.extend(matches)
    claims.extend(RELATED_CLAIMS.get(doc.id, ()))
    doc.meta.update(entry.model_dump(exclude={"id", "title", "links", "evidence"}),
                    group=topic.meta["group"], author=book["author"], book=book["id"], books=[book["id"]],
                    aliases=list(dict.fromkeys([entry.title, *entry.aliases])),
                    concepts=entry.topics, citations=quotes, evidence=list(dict.fromkeys(claims)),
                    questions=[entry.question], senses=[], links=[])
    def block(kind, text):
        i = len(doc.blocks)
        if kind == "h2":
            doc.toc.append(dict(i=i, title=text, level=2))
        doc.blocks.append(dict(text=text, kind=kind, line=i+1))
    block("p", entry.definition)
    for label, body in [("举例", entry.example), ("容易混淆", entry.distinction)]:
        block("h2", label)
        block("p", body)
    if quotes:
        block("h2", "原著依据")
        for q in quotes:
            block("quote", q["quote"])
            block("p", "《" + catalog.docs[q["doc"]].title + "》 " + q.get("unit", ""))
    else:
        block("p", "原文位置待核实")
    doc.finish()
    return doc


class SectionTerms:
    """Prior mentions for long, single-author book sections beyond the client window."""
    def __init__(self, terms):
        self.names = {}
        manual = {"需要", "生产", "社会", "个人", "具体", "抽象"}
        for term in terms:
            for name in term.meta["aliases"]:
                if name in manual or term.title in manual:
                    continue
                if not 2 <= len(name) <= 50 or name != term.title and re.fullmatch(r"[\u3400-\u9fff]{2}", name):
                    continue
                self.names[name.lower()] = term.id
        patterns = []
        for name in sorted(self.names, key=len, reverse=True):
            prefix = r"(?<![a-z0-9_])" if name[0].isascii() and name[0].isalnum() else ""
            suffix = r"(?![a-z0-9_])" if name[-1].isascii() and name[-1].isalnum() else ""
            if name == "资本":
                suffix = r"(?!家|论|主义)"
            patterns.append(prefix + re.escape(name) + suffix)
        self.pattern = re.compile("|".join(patterns) or r"(?!)", re.IGNORECASE)

    def seen(self, blocks):
        hits = set()
        for b in blocks:
            if b.get("footnote") or b["kind"].startswith("h"):
                continue
            body = re.sub(r"〔注[:：][^〕]+〕|\[\d{1,3}\]|\$[^$\n]+\$|《[^》\n]+》", " ", b["text"])
            hits.update(self.names[m[0].lower()] for m in self.pattern.finditer(body)
                        if m[0].lower() in self.names)
        return sorted(hits)


def install(catalog):
    folder = catalog.root / "reader" / "lexicon"
    problems = catalog.lexicon_problems = []
    catalog.terms = []
    books = {b["id"]: b for b in catalog.books}
    claims = {c["book"] + ":" + c["id"]: c for c in catalog.claims}
    names = defaultdict(list)
    pending = []
    if folder.exists():
        catalog.files.add(folder)
    for path in sorted(folder.glob("b[0-9][0-9].json")):
        catalog.files.add(path)
        try:
            if not path.resolve().is_relative_to(catalog.root) or path.stem not in books:
                raise ValueError("未知来源")
            rows = json.loads(path.read_text(encoding="utf-8-sig"))
            if not isinstance(rows, list):
                raise ValueError("词条应为列表")
        except (OSError, ValueError) as exc:
            problems.append(f"{path.name} · {exc}")
            continue
        for i, row in enumerate(rows):
            try:
                entry = Entry.model_validate(row)
                if not entry.id.startswith("t"+path.stem[1:]+"-") or entry.id in catalog.docs:
                    raise ValueError(f"编号重复或与来源不符 {entry.id}")
                if any(t not in catalog.docs or catalog.docs[t].kind != "concept" for t in entry.topics):
                    raise ValueError(f"主题不存在 {entry.topics}")
                doc = _compile(catalog, entry, path, books[path.stem], problems)
            except (ValidationError, ValueError) as exc:
                problems.append(f"{path.name} 第{i+1}项 · {str(exc)[:250]}")
                continue
            catalog.docs[doc.id] = doc
            catalog.terms.append(doc)
            for topic_id in entry.topics:
                catalog.docs[topic_id].meta.setdefault("terms", []).append(doc.id)
            for claim in doc.meta["evidence"]:
                if claim not in claims:
                    problems.append(f"{entry.id} · 命题待核实 {claim}")
                    continue
                claims[claim].setdefault("terms", []).append(doc.id)
            doc.meta["evidence"] = [c for c in doc.meta["evidence"] if c in claims]
            for alias in doc.meta["aliases"]:
                names[alias.casefold()].append(doc.id)
            pending.extend((doc.id, link.to, link.type) for link in entry.links)

    for doc in catalog.terms:
        doc.meta["senses"] = list(dict.fromkeys(peer for name in doc.meta["aliases"]
            for peer in names[name.casefold()] if peer != doc.id))
        if any(catalog.docs[peer].meta["author"] == doc.meta["author"] for peer in doc.meta["senses"]):
            doc.meta["senseBook"] = books[doc.meta["book"]]["title"]
    policy_path = folder / "alias-policy.json"
    policies = {}
    if policy_path.is_file():
        catalog.files.add(policy_path)
        try:
            policies = json.loads(policy_path.read_text(encoding="utf-8-sig"))
            if not isinstance(policies, dict):
                raise ValueError("主题分类表格式无效")
        except (OSError, ValueError) as exc:
            problems.append(f"别名分类表 · {exc}")
            policies = {}
    for topic in catalog.concepts:
        # Legacy front matter included keywords, entire propositions and subtopics.
        # Keep them searchable, but never treat those as interchangeable definitions.
        keywords = topic.meta["aliases"]
        topic.meta["keywords"] = keywords
        groups = policies.get(topic.id, {})
        if not groups:
            # Unmigrated topics keep their old lookup behavior until curated.
            continue
        if (not isinstance(groups, dict) or set(groups) - {"synonyms","terms","keywords","propositions"}
                or not all(isinstance(words, list) and all(isinstance(w,str) for w in words)
                           for words in groups.values())):
            problems.append(f"{topic.title} · 别名分类格式无效")
            topic.meta["aliases"] = [topic.title]
            continue
        approved = [a for a in groups.get("synonyms", []) if a in keywords]
        topic.meta["aliases"] = list(dict.fromkeys([topic.title, topic.path.stem, *approved]))
        classified = [word for group in groups.values() for word in group]
        missing = set(keywords) - {topic.title, topic.path.stem, *classified}
        redundant = set(classified) - set(keywords)
        if missing or redundant or len(set(classified)) != len(classified):
            problems.append(f"{topic.title} · 核查词表 {sorted(missing | redundant)}")
    for start, end, label in pending + [r for r in COMPARISONS if r[0] in catalog.docs and r[1] in catalog.docs]:
        if end == start or end not in catalog.docs or catalog.docs[end].kind != "term":
            problems.append(f"{start} · 无效关系 {label} {end}")
            continue
        link = dict(type=label, to=end)
        if link not in catalog.docs[start].meta["links"]:
            catalog.docs[start].meta["links"].append(link)
    catalog.term_index = names
    by_book = defaultdict(list)
    for term in catalog.terms:
        by_book[term.meta["book"]].append(term)
    catalog.section_terms = {key: SectionTerms(rows) for key, rows in by_book.items()}
    catalog.study = load_study(catalog, folder / "study.json")
