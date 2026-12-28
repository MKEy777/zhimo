from __future__ import annotations

import json
import re
from collections import defaultdict
from pathlib import Path

import pytest

from reader.backend.guides import BOOK_TITLES
from reader.backend.originals import build_originals

ROOT = Path(__file__).resolve().parents[2]
MARKER = re.compile(r"<!-- (page|chapter): (\d+)(?: href: (.+))? -->")
CORRECTIONS = {
    "b02:c9:1": (13, 14, "b02-1", 2131, "第六章 不变资本和可变资本"),
    "b02:c26:0": (87, 88, "b02-3", 25149, "第十四章 起反作用的各种原因"),
    "b02:c26:1": (87, 88, "b02-3", 25149, "第十四章 起反作用的各种原因"),
    "b02:c48:0": (112, 114, "b02-3", 29236, "第四十章 级差地租的第二形式（级差地租II）"),
    "b08:c17:0": (24, 23, "b08", 1776, "11 转折点的反思：调整和彻底转变"),
}


@pytest.fixture(scope="module")
def corpus():
    guide = (ROOT / "阅读顺序.md").read_text(encoding="utf-8-sig")
    slugs = re.findall(r"\[原文\]\(work/([^/]+)/book\.md\)", guide)
    slugs.extend(next(ROOT.glob(f"work/{pattern}/book.md")).parent.name for pattern in ("03_*", "04_*"))
    books = [dict(id=f"b{i:02}", slug=slug, title=title, author=author, ref=i > 10)
             for i, (slug, (author, title)) in enumerate(zip(slugs, BOOK_TITLES, strict=True), 1)]
    docs, claims = build_originals(ROOT, books)
    return books, {doc.id: doc for doc in docs}, claims


def test_document_order_and_finished_plain_text(corpus):
    books, docs, _ = corpus
    assert list(docs) == ["b01", "b02-1", "b02-2", "b02-3", *[f"b{i:02}" for i in range(3, 13)]]
    by_id = {book["id"]: book for book in books}
    for doc in docs.values():
        book = by_id[doc.meta["book"]]
        assert doc.kind == "book"
        assert doc.path == ROOT / "work" / book["slug"] / "book.md"
        assert doc.meta["author"] == book["author"]
        assert doc.meta["ref"] is book["ref"]
        assert doc.version and doc.blocks and doc.toc
        assert doc.chars == sum(len(block["text"]) for block in doc.blocks)
        last_line = 0
        position = 0
        for i, block in enumerate(doc.blocks):
            assert block["i"] == i
            assert block["start"] == position
            assert 0 < block["line"] and last_line <= block["line"]
            assert block["kind"] in {"p", "quote", "h2", "h3"}
            assert block["text"].strip() and block["unit"] and block["hash"]
            assert "html" not in block and "<!--" not in block["text"]
            position += len(block["text"])
            last_line = block["line"]
        targets = [entry["i"] for entry in doc.toc]
        assert targets == sorted(set(targets))
        for entry in doc.toc:
            assert entry["level"] in (2, 3)
            assert doc.blocks[entry["i"]]["kind"] == f"h{entry['level']}"


def test_chapters_target_the_original_body(corpus):
    _, docs, _ = corpus
    cases = {
        "b02-1": (25, "第一章 商品", 800, None),
        "b02-2": (21, "第一章 货币资本的循环", 14882, None),
        "b02-3": (52, "第一章 成本价格和利润", 23099, None),
        "b03": (66, "第六章 自然价值", 1153, 117),
        "b04": (6, "第六章 经济周期", 1794, 251),
        "b05": (16, "第六章 21世纪资本—劳动划分", 3165, 236),
        "b06": (14, "第1章 制度与制度变迁导论", 86, 15),
        "b07": (8, "第七章 国内国际失衡", 2048, None),
        "b08": (15, "11 转折点的反思：调整和彻底转变", 1658, None),
        "b09": (13, "第五章 工业革命及其引发的不满", 1186, None),
        "b10": (11, "第七章 充滿辯證的進步之路", 2266, 281),
        "b11": (66, "Chapter I. The Origin of Value", 1227, None),
        "b12": (7, "Siebentes Kapitel. Das Gesamtbild der Volkswirtschaft", 2579, 515),
    }
    chapter = re.compile(r"^(?:第[一二三四五六七八九十0-9]+章|\d{2} |Chapter |[A-ZÄÖÜ][a-zäöü]+ Kapitel\.)")
    for doc_id, (count, title, line, page) in cases.items():
        doc = docs[doc_id]
        assert sum(bool(chapter.match(entry["title"])) for entry in doc.toc) == count, doc_id
        target = next(entry for entry in doc.toc if entry["title"] == title)
        block = doc.blocks[target["i"]]
        assert (block["line"], block.get("page")) == (line, page), doc_id

    assert [docs[f"b02-{i}"].blocks[0]["chapter"] for i in (1, 2, 3)] == [1, 41, 72]
    assert [docs[f"b02-{i}"].blocks[-1]["chapter"] for i in (1, 2, 3)] == [40, 71, 134]
    assert [docs[f"b02-{i}"].meta["volume"] for i in (1, 2, 3)] == [1, 2, 3]
    assert {"附录 经济变动的分析*", "译名对照表"} <= {entry["title"] for entry in docs["b04"].toc}
    assert {"中文版自序", "中文版自序（原文）", "译者序", "导言", "结论", "致谢", "注释"} <= {
        entry["title"] for entry in docs["b05"].toc
    }
    assert sum("技术革命的未竟之路" in entry["title"] for entry in docs["b08"].toc) == 1
    introduction = docs["b01"]
    assert [introduction.blocks[entry["i"]]["line"] for entry in introduction.toc[:2]] == [6, 32]


def test_ocr_headings_and_reference_text(corpus):
    _, docs, _ = corpus
    mistaken = next(block for block in docs["b10"].blocks if block["line"] == 469)
    assert mistaken["kind"] == "p" and mistaken["text"].startswith("第二章「運河的願景」舉出")
    book = docs["b10"]
    mixed = [block for block in book.blocks if block["line"] == 522]
    assert [block["kind"] for block in mixed] == ["p", "h2", "p"]
    assert mixed[0]["unit"] == "第一章 對科技的掌控"
    assert mixed[2]["unit"] == "第二章 運河的願景"
    assert mixed[0]["text"].endswith("⤴") and mixed[2]["text"].startswith("謹慎行事")

    english = docs["b11"].blocks
    assert any(block["text"].startswith("Whence do things get their value? If we put the question to any intelligent")
               for block in english)
    assert all(not block["text"].startswith(("NV-I-", "Up to table of contents")) for block in english)
    german = docs["b12"].blocks
    assert any(block.get("page") == 0 and block["unit"] == "文件页序 0" for block in german)
    assert all(not re.fullmatch(r"Page \d+", block["text"]) for block in german)


def _source_units(path: Path):
    units = defaultdict(list)
    current = None
    for line, raw in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
        if marker := MARKER.fullmatch(raw):
            current = (marker[1], int(marker[2]))
            href = marker[3]
        elif current and raw.strip():
            units[current].append((line, href, raw))
    return units


def test_all_packed_quotes_and_location_candidates(corpus):
    books, docs, claims = corpus
    assert len(claims) == 277
    seen = set()
    corrected = set()
    alternatives = {}
    total_locations = 0
    actual_claims = iter(claims)
    for book in books:
        book_id, slug = book["id"], book["slug"]
        packed = json.loads((ROOT / "output" / slug / "pack.json").read_text(encoding="utf-8-sig"))["claims"]
        source = _source_units(ROOT / "work" / slug / "book.md") if packed else {}
        for original in packed:
            claim = next(actual_claims)
            assert claim["book"] == book_id
            assert {key: claim[key] for key in original if key != "anchors"} == {
                key: value for key, value in original.items() if key != "anchors"
            }
            for index, (pack_anchor, anchor) in enumerate(zip(original["anchors"], claim["anchors"], strict=True)):
                anchor_id = f"{book_id}:{original['id']}:{index}"
                assert anchor["id"] == anchor_id and anchor_id not in seen
                seen.add(anchor_id)
                assert {key: anchor[key] for key in pack_anchor} == pack_anchor
                field = "chapter" if "chapter" in pack_anchor else "page"
                marker = pack_anchor[field]
                quote = pack_anchor["quote"]
                places = anchor["locations"]
                assert places, anchor_id
                total_locations += len(places)
                assert isinstance(anchor["corrected"], bool)
                if anchor["corrected"]:
                    saved, marker, doc, line, unit = CORRECTIONS[anchor_id]
                    assert saved == pack_anchor[field]
                    assert [(place["doc"], place["line"], place["unit"]) for place in places] == [(doc, line, unit)]
                    corrected.add(anchor_id)
                if len(places) > 1:
                    alternatives[anchor_id] = [place["line"] for place in places]
                matches = [(line, href) for line, href, raw in source[field, marker] for _ in range(raw.count(quote))]
                assert [(place["line"], place.get("href")) for place in places] == matches, anchor_id
                for place in places:
                    doc = docs[place["doc"]]
                    block = doc.blocks[place["i"]]
                    assert doc.meta["book"] == book_id
                    assert block[field] == place[field] == marker
                    assert (block["line"], block["unit"], block["hash"]) == (place["line"], place["unit"], place["hash"])
                    assert len(block["text"].split(quote)) - 1 > place["nth"]

    assert next(actual_claims, None) is None
    assert len(seen) == 597 and total_locations == 598
    assert corrected == CORRECTIONS.keys()
    assert alternatives == {"b08:c13:1": [1178, 1198]}


def test_pdf_labels_follow_body_when_pack_section_label_differs(corpus):
    _, _, claims = corpus
    anchors = {anchor["id"]: anchor for claim in claims for anchor in claim["anchors"]}
    cases = {
        "b03:c30:0": (274, "第六卷 · 第二章 国家经济的领域"),
        "b06:c7:0": (34, "第2章 合作：理论问题"),
    }
    for anchor_id, (page, unit) in cases.items():
        anchor = anchors[anchor_id]
        assert anchor["page"] == page and not anchor["corrected"]
        assert [(p["page"], p["unit"]) for p in anchor["locations"]] == [(page, unit)]
