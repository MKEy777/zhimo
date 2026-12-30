"""Adapt the existing reading guide and Markdown library without rewriting the books."""
from __future__ import annotations

import hashlib
import html
import json
import os
import re
from dataclasses import replace
from pathlib import Path
from urllib.parse import unquote

import yaml
from markdown_it import MarkdownIt

from .guides import BOOK_TITLES, CHAPTER_GROUPS, ESSAY_EVIDENCE, NAVIGATION, PROBLEMS, RECAP, STUDY_SECTIONS, TOPICS
from .types import Document
from . import lexicon

GUIDE = "阅读顺序.md"
READER = "output/cross-book/reader"
CONCEPTS = "wiki/02_Wiki/concepts"
WIKILINK = re.compile(r"\[\[([^\[\]]+?)\]\]")
LINK = re.compile(r"(?<!!)\[([^\]\n]+)\]\(([^)\n]+)\)")
MARKDOWN = MarkdownIt("commonmark", {"html": False, "linkify": False}).enable(["table", "strikethrough"])
CACHE_VERSION = "v1"


def file_version(path: Path) -> str:
    stat = path.stat()
    return f"{stat.st_mtime_ns}-{stat.st_size}"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8-sig")


def simple_id(name: str) -> str:
    return "c" + hashlib.sha256(name.encode()).hexdigest()[:10]


def slug_label(title: str) -> str:
    return re.sub(r"[\s《》〈〉：，、·._/-]", "", title).lower()


def _parts(source: str) -> tuple[dict, str, int]:
    if not source.startswith("---\n"):
        return {}, source, 0
    header, split, body = source[4:].partition("\n---\n")
    if not split:
        return {}, source, 0
    return yaml.safe_load(header) or {}, body, source.count("\n") - body.count("\n")


def _visible(body: str, kind: str, books: list[dict]) -> str:
    """Preserve physical line numbers for QMD and highlights when hiding pipeline fields."""
    sections = STUDY_SECTIONS.get(kind)
    lines = body.splitlines()
    skip = False
    placeholder = False
    number = None
    for i, original in enumerate(lines):
        heading = re.match(r"^## (\d+)\.\s+", original)
        if sections and heading:
            number = int(heading[1])
            skip = number not in sections
            placeholder = False
            if not skip:
                lines[i] = "## " + sections[number]
        if original.startswith("**单源时的占位") or (
            kind == "concept" and re.match(r"^### 3\.3\s+与我的", original)
        ):
            placeholder = True
        if skip or placeholder or original.startswith(("# ", "<!--", "> 2026-")):
            lines[i] = ""
            continue
        if kind in ("map", "note", "concept"):
            line = re.sub(r"\s*[\x60]\(supported by: .*?\)[\x60]", "", lines[i])
            line = re.sub(r"^(### )\d+\.\d+\s+", r"\1", line)
            line = line.replace("- [ ] ", "- ").replace("❌ ", "")
            if kind == "map" and line.startswith("|"):
                columns = [part.strip() for part in line.strip("| ").split("|")]
                if number == 8 and len(columns) == 5:
                    columns = [columns[i] for i in [0, 1, 4]]
                    if columns[0] == "Book":
                        columns = ["著作", "笔记", "阅读重点"]
                    line = "| " + " | ".join(columns) + " |"
                elif number == 6 and len(columns) == 3:
                    line = "| " + " | ".join(columns[:2]) + " |"
            for book in books:
                if kind == "map" and number == 8 and "[[01_Raw/" in line:
                    line = line.replace(f"| {book['slug']} |", f"| {book['title']} |")
                if book["slug"] in line and "](../" not in line and "[[01_Raw/" not in line:
                    line = line.replace(book["slug"], book["title"])
            if kind == "concept":
                line = re.sub(r"^目前唯一来源主张[：:]|^目前单一来源。", "", line)
                line = re.sub(r"^本组外（不改对方文件）", "跨组概念", line)
                line = re.sub(r"^### 反模式 \(Anti-patterns\)", "### 常见误读", line)
                line = re.sub(r"^### 验收标准$", "### 自查", line)
                line = re.sub(r"\s*（非本页 source）", "", line)
                line = line.replace("尚未并入 sources", "对照材料").replace("本页 sources", "本页的直接依据")
                line = line.replace("本页 aliases", "本概念的别名").replace(" restyle 为", "改写为")
                line = re.sub(r" \(≤ 100 字\)", "", line)
            line = line.replace("Primary source", "主要来源")
            for old, new in (("**Operational form**", "**机制**"), ("**Verbatim**", "**原文**"),
                             ("**Take**", "**要点**"), ("**本 source 的", "**本书的"),
                             ("**(source:", "**(出处"), ("**(Source:", "**(出处")):
                line = line.replace(old, new)
            lines[i] = line
        if kind == "analysis" and (original.startswith("只比较 ") or original.startswith("自动冲突")):
            lines[i] = re.sub(r"^.*?(?:下面按问题重聚类，|核对后：)", "", original)
            if original.startswith("只比较 "):
                lines[i] = ""
    return "\n".join(lines)


def _markdown_blocks(doc: Document, body: str, offset: int) -> None:
    env = {}
    tokens = MARKDOWN.parse(body, env)
    navigation = NAVIGATION.get(doc.id, [])
    if navigation and any(token.type == "heading_open" and token.tag in ("h2", "h3") for token in tokens):
        navigation = []
    i = 0
    while i < len(tokens):
        first = tokens[i]
        end = i + 1
        if first.nesting == 1:
            while end < len(tokens):
                end += 1
                if tokens[end-1].level == first.level and tokens[end-1].nesting == -1:
                    break
        fragment = MARKDOWN.renderer.render(tokens[i:end], MARKDOWN.options, env).strip()
        i = end
        if not fragment:
            continue
        tag = first.tag or "p"
        text = html.unescape(re.sub(r"<[^>]+>", "", fragment))
        if tag not in ("p", "h2", "h3", "h4"):
            text = re.sub(r"\n+", "\n", text)
        if not text.strip():
            continue
        block = dict(kind=tag, text=text, line=offset + (first.map or [0])[0] + 1)
        if tag != "p" or "<" in fragment[3:-4] or "\n" in text:
            block["html"] = fragment
        if tag in ("h2", "h3") and len(text) < 100:
            doc.toc.append(dict(i=len(doc.blocks), title=text, level=int(tag[1])))
        for prefix, title in navigation:
            if text.startswith(prefix):
                doc.toc.append(dict(i=len(doc.blocks), title=title, level=2))
        doc.blocks.append(block)
    doc.finish()


class Catalog:
    def __init__(self, root: Path, folder: Path | None = None, previous: Catalog | None = None):
        from .originals import build_originals

        self.root = root.resolve()
        root = self.root
        self.docs: dict[str, Document] = {}
        self.books: list[dict] = []
        self.by_path: dict[Path, list[str]] = {}
        self.wiki_ids: dict[str, str] = {}
        self.rounds = [
            {"name": "综合理解", "groups": []}, {"name": "概念深化", "groups": []},
            {"name": "原著精读", "groups": []}, {"name": "独立分析", "groups": []},
        ]
        self.guide = read(root / GUIDE)
        self.files = {root / GUIDE}
        self._book_list()
        self._outline()
        self.claims = []
        self._original_stamps = {}
        self._reused_books = set()
        for book in self.books:
            ident = book["id"]
            source = self.root / "work" / book["slug"] / "book.md"
            pack = self.root / "output" / book["slug"] / "pack.json"
            if any(not path.resolve().is_relative_to(self.root) for path in (source, pack)):
                raise ValueError("书稿与命题必须位于项目内")
            self.files.add(pack)
            stamp = (source, file_version(source), file_version(pack) if pack.exists() else "",
                     book["title"], book["author"], book["ref"])
            self._original_stamps[ident] = stamp
            if previous and previous._original_stamps.get(ident) == stamp:
                # A refreshed catalog can share finished text and section indexes.
                # Link metadata is rebuilt independently for the new concept cards.
                docs = [replace(d, meta=dict(d.meta)) for d in previous.docs.values()
                        if d.kind == "book" and d.meta["book"] == ident]
                claims = [dict(c) for c in previous.claims if c["book"] == ident]
                self._reused_books.add(ident)
            else:
                docs, claims = build_originals(self.root, [book])
            book["docs"] = [self.register(d).id for d in docs]
            self.claims.extend(claims)
        self._course()
        self._render(folder)
        self._links()
        self._index_claims()
        self._index_footnotes()
        lexicon.install(self)
        self._aliases = [(term.lower(), d.id) for d in [*self.terms, *self.concepts]
                         for term in d.meta["aliases"] if 2 <= len(term) <= 50]
        self._topic_aliases = [(name, key) for name, key in self._aliases if self.docs[key].kind == "concept"]
        self.revision = self.signature()
        self.sequence = [[i for group in r["groups"] for i in group["ids"]] for r in self.rounds]

    def signature(self) -> str:
        paths = self.files | {self.root / CONCEPTS, self.root / READER, self.root / "output", self.root / "work",
                              self.root / "reader" / "lexicon"}
        s = "|".join(f"{p.relative_to(self.root)}={file_version(p) if p.exists() else '-'}" for p in sorted(paths))
        return hashlib.sha256(s.encode()).hexdigest()[:16]

    def register(self, doc: Document) -> Document:
        if not doc.path.resolve().is_relative_to(self.root):
            raise ValueError("书库资料必须位于项目内")
        if doc.id in self.docs:
            raise ValueError(f"重复文档编号 {doc.id}")
        self.docs[doc.id] = doc
        if doc.kind != "essay":
            self.files.add(doc.path)
            self.by_path.setdefault(doc.path.resolve(), []).append(doc.id)
            if doc.kind != "book":
                self.wiki_ids[doc.path.stem] = doc.id
        return doc

    def _book_list(self) -> None:
        pairs = re.findall(r"\[单书笔记\]\(([^)]+)\).*?\[原文\]\(work/([^/]+)/book.md\).*?（读本 (.+?)） *\n  ([^\n]+)", self.guide)
        if len(pairs) != 10:
            raise ValueError("阅读顺序.md 中的十本主读链接不完整")
        ordered = list(enumerate(pairs, 1))
        for n, glob in enumerate(("03_*", "04_*"), 11):
            path = next(self.root.glob(f"work/{glob}/book.md"), None)
            if path:
                ordered.append((n, ("", path.parent.name, "", "")))
        for n, (note, slug, chapters, hint) in ordered:
            author, title = BOOK_TITLES[n-1]
            refs = []
            for group in chapters.split("、") if chapters else []:
                nums = [int(v) for v in re.findall(r"\d+", group)]
                refs.extend(f"ch{j:02}" for j in range(nums[0], nums[-1]+1))
            book = dict(id=f"b{n:02}", slug=slug, title=title, author=author, ref=not note,
                        chapters=refs, hint=hint, note=f"n{n:02}" if note else "")
            self.books.append(book)
            if note:
                self.register(Document(book["note"], title, "note", self.root / note,
                                       meta=dict(book=book["id"], author=author, hint=hint)))
        # Newly prepared books are available in the library without reordering the course.
        known = {item["slug"] for item in self.books}
        for path in sorted(self.root.glob("output/*/pack.json")):
            slug = path.parent.name
            if slug in known or not (self.root / "work" / slug / "book.md").is_file():
                continue
            self.files.add(path)
            pack = json.loads(read(path))
            if pack.get("status") == "ready":
                self.books.append(dict(id="b"+simple_id(slug), slug=slug, title=pack["title"],
                                       author="", ref=False, chapters=[], hint="", note="", extra=True))

    def _outline(self) -> None:
        guide = self.guide
        section = guide.split("## 进阶")[0]
        chapters = sorted((self.root / READER).glob("[0-9][0-9]-*.md"))
        if len(chapters) != 14:
            raise ValueError("读本需要 00 到 13 共 14 篇")
        question_section = re.split(r"(?m)^## (?:各章的核心问题|读完应能回答的问题)$",
                                    read(chapters[-1]), maxsplit=1)[1]
        questions = re.split(r"(?m)^## ", question_section, maxsplit=1)[0]
        tests = [s for s in questions.split("\n\n") if s.strip()]
        for n, path in enumerate(chapters):
            label = read(path).splitlines()[0].lstrip("# ")
            chapter = f"ch{n:02}"
            title = re.sub(r"^第[一二三四五六七八九十]+章\s+", "", label)
            meta = dict(number=n, concepts=[], questions=[], books=[b["id"] for b in self.books if chapter in b["chapters"]])
            if n in RECAP:
                meta["recap"] = RECAP[n]
            if n in range(1, 13):
                excerpt = section.split(f"({READER}/{path.name})", 1)[1].split("\n\n", 1)[0]
                meta["questions"] = [excerpt.splitlines()[1].strip(), tests[n-1].strip()]
                for name, link in LINK.findall(excerpt):
                    file = self.root / link
                    cid = simple_id(file.stem)
                    meta["concepts"].append(cid)
                    self.register(Document(cid, name, "concept", file, meta={"parent": chapter}))
            if n == 13:
                meta["questions"] = [s.strip() for s in tests]
            self.register(Document(chapter, title, "chapter", path, meta=meta))
        for idx, (name, link) in enumerate([(a, b) for a, b in LINK.findall(section) if "/cross-book/" in b and b.startswith("wiki/")], 1):
            self.register(Document(f"map{idx}", name, "map", self.root / link))
        self.register(Document("analysis", "跨书观点分析", "analysis", self.root / "output/cross-book/analysis.md"))
        self.register(Document("method", "交叉验证操作卡", "method",
                               self.root / "wiki/02_Wiki/methods/political-economy-crosscheck.md"))
        self.register(Document("steps", "核对原文的方法", "method",
                               self.root / ".cursor/skills/political-economy-crosscheck/SKILL.md"))
        for path in (self.root / CONCEPTS).glob("*.md"):
            if path.stem not in self.wiki_ids:
                self.register(Document(simple_id(path.stem), path.stem, "concept", path))

    def _course(self) -> None:
        def group(round_no: int, title: str, ids: list[str]) -> None:
            for doc_id in ids:
                self.docs[doc_id].meta["group"] = title
                self.docs[doc_id].meta["round"] = round_no
            self.rounds[round_no-1]["groups"].append(dict(title=title, ids=ids))

        group(1, "导读", ["ch00"])
        # The first encounter in the reading guide and the thematic course are
        # separate relationships. For example, chapter 9 introduces a value concept.
        index = self.root / "wiki/index.md"
        self.files.add(index)
        sections = read(index).partition("## 概念目录")[2].partition("## 回到原文")[0]
        themes = [[simple_id(Path(path).stem) for _, path in LINK.findall(section) if "/concepts/" in path]
                  for section in re.split(r"^### ", sections, flags=re.M)[1:]]
        guided = [cid for n in range(1, 13) for cid in self.docs[f"ch{n:02}"].meta["concepts"]]
        if len(themes) != 4 or sorted(cid for ids in themes for cid in ids) != sorted(guided):
            raise ValueError("Wiki 主题目录与阅读清单的概念卡不一致，请检查 wiki/index.md")
        for idx, (a, b) in enumerate(CHAPTER_GROUPS, 1):
            ids = [f"ch{n:02}" for n in range(a, b+1)]
            concepts = themes[idx-1]
            mid = f"map{idx}"
            self.docs[mid].meta["concepts"] = concepts
            group(1, TOPICS[idx-1], ids+[mid])
            group(2, TOPICS[idx-1], concepts)
        group(1, "综合复习", ["ch13", "map5", "analysis", "method"])
        for book in self.books:
            if book["note"]:
                group(3, book["title"], book["docs"])
        for i, (title, refs, desc) in enumerate(PROBLEMS, 1):
            chapter_ids = [f"ch{n:02}" for n in refs]
            evidence, challenge = ESSAY_EVIDENCE[i-1]
            meta = dict(chapters=chapter_ids, evidence=evidence, challenge=challenge,
                        concepts=[c for j in chapter_ids for c in self.docs[j].meta["concepts"]])
            doc = self.register(Document(f"essay{i}", title, "essay", self.root/GUIDE, meta=meta))
            doc.blocks = [dict(kind="p", text=desc, line=0)]
            doc.finish()
        group(4, "现实经济问题", [f"essay{n}" for n in range(1, len(PROBLEMS)+1)])

    def _resolve(self, name: str, target: str) -> str:
        key = unquote(target).split("#")[0].removesuffix(".md").strip().rsplit("/", 1)[-1]
        ident = self.wiki_ids.get(key) or self.wiki_ids.get(name)
        if key == "SKILL":
            ident = "steps"
        if key in ("index", "reading-index", "concepts"):
            ident = "@library" if key == "reading-index" else "@concepts"
        if not ident:
            return name
        if ident in self.docs and self.docs[ident].kind == "note" and name == key:
            name = "单书笔记"
        return f"[{name}](#doc-{ident})"

    def _render(self, folder: Path | None) -> None:
        cache_file = folder / "articles.json" if folder else None
        try:
            previous = json.loads(read(cache_file)) if cache_file and cache_file.is_file() else {}
            if not isinstance(previous, dict):
                previous = {}
        except (ValueError, OSError):
            previous = {}
        cache = {}
        compiler = CACHE_VERSION + file_version(Path(__file__)) + file_version(Path(__file__).with_name("guides.py"))
        book_keys = {x["slug"]: x["id"] for x in self.books}
        links = simple_id(json.dumps([self.wiki_ids, book_keys], sort_keys=True))
        for doc in self.docs.values():
            if doc.kind in ("book", "essay"):
                continue
            stamp = compiler + links + file_version(doc.path)
            saved = previous.get(doc.id, {})
            if (isinstance(saved, dict) and saved.get("stamp") == stamp
                    and all(k in saved for k in ("blocks", "toc", "version", "chars", "fields"))):
                doc.blocks = saved["blocks"]
                doc.toc = saved["toc"]
                doc.version = saved["version"]
                doc.chars = saved["chars"]
                doc.meta.update(saved["fields"])
                cache[doc.id] = saved
                continue
            front, body, offset = _parts(read(doc.path))
            fields = {}
            if doc.kind == "concept":
                refs = front.get("sources", [])
                fields = dict(aliases=list(dict.fromkeys([front.get("concept", doc.title), *front.get("aliases", [])])),
                              sources=[dict(s, book=book_keys.get(s["book"], s["book"])) for s in refs],
                              related=front.get("related_concepts", []), conflicts=front.get("contradictions", []),
                              books=[book_keys[s["book"]] for s in refs if s["book"] in book_keys])
            body = _visible(body, doc.kind, self.books)
            body = LINK.sub(lambda m: self._resolve(m[1], m[2]), body)
            body = WIKILINK.sub(lambda m: self._resolve(m[1].split("|")[-1].rsplit("/", 1)[-1],
                                                         m[1].split("|")[0]), body)
            _markdown_blocks(doc, body, offset)
            if doc.kind == "concept":
                fields["definition"] = next((b["text"] for b in doc.blocks if b["kind"] == "p"), "")
                fields["mechanism"] = next((b["text"].strip() for b in doc.blocks[3:] if b["kind"] == "p"), "")
                scope = next((b["i"] for b in doc.blocks if b["text"] == "适用边界"), None)
                if scope is not None and scope + 1 < len(doc.blocks):
                    fields["boundary"] = doc.blocks[scope+1]["text"].strip()
            cache[doc.id] = dict(blocks=doc.blocks, toc=doc.toc, version=doc.version,
                                 chars=doc.chars, fields=fields, stamp=stamp)
            doc.meta.update(fields)
        if cache_file and cache != previous:
            folder.mkdir(parents=True, exist_ok=True)
            temp = cache_file.with_suffix(f".{os.getpid()}.tmp")
            temp.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf8")
            temp.replace(cache_file)

    def _links(self) -> None:
        self.concepts = [doc for doc in self.docs.values() if doc.kind == "concept"]
        by_title = {slug_label(v): doc.id for doc in self.concepts
                    for v in [doc.path.stem, doc.title, *doc.meta["aliases"]]}
        for doc in self.concepts:
            for field in ("related", "conflicts"):
                keys = [slug_label(str(k)) for k in doc.meta[field] or []]
                doc.meta[field] = list(dict.fromkeys(by_title[k] for k in keys if k in by_title and by_title[k] != doc.id))
            for label, field in (("上游概念", "upstream"), ("下游概念", "downstream")):
                relations = []
                for block in doc.blocks:
                    for row in block["text"].splitlines():
                        if not row.startswith(label):
                            continue
                        content = re.split(r"[:：]", row, maxsplit=1)[-1]
                        for term in re.split(r"[；;、]", content):
                            key = slug_label(re.split(r"[（(]", term)[0].strip(" 。"))
                            if key in by_title and by_title[key] != doc.id:
                                relations.append(by_title[key])
                doc.meta[field] = list(dict.fromkeys(relations))
            doc.meta["related"] = list(dict.fromkeys(
                [*doc.meta["related"], *doc.meta["upstream"], *doc.meta["downstream"]]
            ))
            doc.meta["chapters"] = [doc.meta["parent"]] if doc.meta.get("parent") else []
        for book in self.books:
            concept_ids = [doc.id for doc in self.concepts if book["id"] in doc.meta["books"]]
            for key in [*book["docs"], book["note"]]:
                if key:
                    self.docs[key].meta["concepts"] = concept_ids

    def _index_claims(self) -> None:
        self.anchors = {a["id"]: a for c in self.claims for a in c["anchors"]}
        excerpts = {doc.id: "\n".join(b["text"] for b in doc.blocks) for doc in self.concepts}
        for c in self.claims:
            c["concepts"] = []
            # Never append the refreshed terms to a list shared with the previous catalog.
            c.pop("terms", None)
            for doc in self.concepts:
                if c["book"] not in doc.meta["books"]:
                    continue
                quoted = any(a["quote"] and a["quote"] in excerpts[doc.id] for a in c["anchors"])
                if quoted or any(k in c["topic"] or k in c["proposition"] for k in doc.meta["aliases"] if len(k) >= 3):
                    c["concepts"].append(doc.id)
                if quoted:
                    doc.meta.setdefault("evidence", []).append(c["book"]+":"+c["id"])

    def _index_footnotes(self) -> None:
        for doc in self.docs.values():
            if doc.kind != "book" or doc.meta["book"] in self._reused_books:
                continue
            targets = {}
            for block in doc.blocks:
                match = re.match(r"^\[(\d{1,3})\]", block["text"])
                if match:
                    key = (block["unit"], match[1])
                    targets[key] = block["i"] if key not in targets else None
                    block["footnote"] = True
            for block in doc.blocks:
                if block.get("footnote") or "[" not in block["text"]:
                    continue
                for number in re.findall(r"\[(\d{1,3})\]", block["text"]):
                    target = targets.get((block["unit"], number))
                    if target is not None and target > block["i"]:
                        block.setdefault("refs", {})[number] = target

    def blocks(self, doc: Document, start: int, limit: int) -> list[dict]:
        rows = doc.blocks[start:start+limit]
        if not start or not rows or doc.kind != "book" or rows[0]["kind"].startswith("h"):
            return rows
        # Bound first-mention work to this section even after jumping deep into a volume.
        # Term disambiguation needs the sentence context and runs in the client.
        headings = {item["i"] for item in doc.toc}
        begin = start
        while begin and doc.blocks[begin-1].get("unit") == rows[0].get("unit"):
            prev = doc.blocks[begin-1]
            if (prev["kind"].startswith("h") or prev["i"] in headings or
                    prev["kind"] == "p" and len(prev["text"]) < 100 and re.match(r"^[1-4]．\s*[\u3400-\u9fff]",prev["text"])):
                break
            begin -= 1
        if begin < start:
            prefix = "\n".join(b["text"] for b in doc.blocks[begin:start]).lower()
            seen = sorted({ident for alias, ident in self._topic_aliases if alias in prefix})
            rows[0] = {**rows[0], "priorTips": seen, "sectionStart":begin}
            terms = self.section_terms.get(doc.meta["book"])
            if terms and start - begin > 60:
                rows[0]["priorTerms"] = terms.seen(doc.blocks[begin:start-60])
        else:
            rows[0] = {**rows[0], "sectionStart":start}
        return rows

    def info(self) -> dict:
        return dict(revision=self.revision, rounds=self.rounds, books=self.books, termCount=len(self.terms),
                    lexiconProblems=self.lexicon_problems, study=self.study,
                    docs={k: d.info() for k, d in self.docs.items()},
                    claimCount=len(self.claims), anchorCount=len(self.anchors))
