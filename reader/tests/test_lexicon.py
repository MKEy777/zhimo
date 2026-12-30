"""Regression checks for the two pilot texts and the full offline lexicon."""
import json
from pathlib import Path

import pytest

from reader.backend import retrieval
from reader.backend.catalog import Catalog
from reader.backend.lexicon import _resolve
from reader.backend.store import Store

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def catalog():
    return Catalog(ROOT)


def test_source_integrity_and_stable_topics(catalog):
    assert not catalog.lexicon_problems, catalog.lexicon_problems
    assert len(catalog.concepts) == 66 and [len(r) for r in catalog.sequence] == [21, 66, 12, 8]
    assert len(catalog.claims) == 277 and len(catalog.anchors) == 597
    assert not set(catalog.sequence[1]).intersection(t.id for t in catalog.terms)
    for t in catalog.terms:
        m = t.meta
        assert m["citations"] and m["topics"] and m["definition"] and m["example"]
        assert m["answer"] and m["question"] and m["distinction"]
        for topic in m["topics"]:
            assert t.id in catalog.docs[topic].meta["terms"]
        for edge in m["links"]:
            assert catalog.docs[edge["to"]].kind == "term"
        for other in m["senses"]:
            assert t.id in catalog.docs[other].meta["senses"]
        for loc in m["citations"]:
            origin = catalog.docs[loc["doc"]]
            assert origin.meta["book"] == m["book"] and origin.kind == "book"
            text = origin.blocks[loc["i"]]["text"]
            assert text.count(loc["quote"]) > loc["nth"], (t.id, loc)


def test_pilot_time_and_comparison(catalog):
    time = catalog.docs["t02-social-time"]
    assert time.title == "社会必要劳动时间"
    assert time.meta["citations"][0]["quote"].startswith("社会必要劳动时间是在现有的社会正常的生产条件下")
    assert time.meta["citations"][0]["doc"] == "b02-1"
    theme = catalog.docs["c21c6195963"]
    assert time.title not in theme.meta["aliases"] and time.id in theme.meta["terms"]
    for title in ("使用价值", "价值量", "价值实体", "劳动二重性", "商品拜物教", "社会必要劳动时间"):
        assert any(catalog.docs[t].title == title for t in theme.meta["terms"]), title
    assert {"t02-value", "t03-value"} <= set(catalog.term_index["价值"])
    assert "t03-value" in catalog.docs["t02-value"].meta["senses"]
    assert not _resolve(catalog, "b02", "b02-1|资本")
    assert not _resolve(catalog, "b02", "b03:c1:0")
    assert not _resolve(catalog, "b02", "b02-1|无法重新定位的已删除定义")
    assert not _resolve(catalog, "b02", "b03|资本")


def test_capital_all_volumes_and_distinct_senses(catalog):
    from reader.lexicon_check import audit
    report = audit(catalog)
    assert not report["problems"], report
    by_title = {d.title:d for d in catalog.terms if d.meta["book"] == "b02"}
    for vol, terms in [
        ("b02-1", ("社会必要劳动时间","必要劳动时间","劳动力","商品拜物教","剩余价值","价格标准","货币")),
        ("b02-2", ("货币资本循环","生产资本循环","商品资本循环","固定资本","简单再生产","扩大再生产")),
        ("b02-3", ("生产价格","平均利润","级差地租","绝对地租")),
    ]:
        for title in terms:
            entry = by_title[title]
            assert any(p["doc"] == vol for p in entry.meta["citations"]), (title,vol)
            assert entry.id in catalog.term_index[title]
    assert "t03-surplus-value" in by_title["剩余价值"].meta["senses"]
    assert by_title["价值尺度"].id not in by_title["价格标准"].meta["senses"]
    assert set(catalog.term_index["社会必要劳动时间"]) == {"t02-social-time"}
    for topic in catalog.concepts:
        if not {"b01", "b02", "b03"}.intersection(topic.meta["books"]):
            assert topic.meta["aliases"] == topic.meta["keywords"], topic.title
    # Same section, far beyond the frontend's bounded scan. Longest match wins.
    rows = [{"kind":"p", "text":"资本主义社会的资本家所关心的社会必要劳动时间。"}]
    prior = catalog.section_terms["b02"].seen(rows)
    assert prior == ["t02-social-time"]
    raw = catalog.docs["b02-1"].path.read_text(encoding="utf-8-sig").splitlines()
    for entry in by_title.values():
        for citation in entry.meta["citations"]:
            assert citation["quote"] in raw[citation["line"]-1], (entry.id, citation["line"])
    anchors = set()
    for title in ("使用价值", "交换价值", "价值", "剩余价值"):
        ids = {catalog.docs[i].meta["book"] for i in catalog.term_index[title]}
        assert ids == {"b02", "b03"}
        anchors.add(by_title[title].meta["citations"][0]["quote"])
    assert len(anchors) == 4


def test_term_retrieval_and_preview(catalog, monkeypatch):
    monkeypatch.setattr(retrieval, "qmd_models_ready", lambda: {"ready": False})
    lookup = retrieval.Retrieval(catalog)
    for hybrid in (False, True):
        for scope in ("all", "concepts"):
            hits = lookup.query("社会必要劳动时间", 20, scope, hybrid)["hits"]
            assert hits[0]["doc"] == "t02-social-time"
            assert any(h["title"] == "商品二因素与价值" for h in hits)
            if scope == "all":
                assert any(h["doc"] == "b02-1" for h in hits)
    for doc, other, title in [("t02-value", "t03-value", "价值"), ("t02-social-time", "t03-marginal", "社会必要劳动时间")]:
        hits = lookup.tutor(title, prompt="请对照其他作者", doc_id=doc)
        assert hits[0]["doc"] == doc and hits[1]["kind"] == "book"
        assert other in {h["doc"] for h in hits}
    assert all(h["kind"] == "book" for h in lookup.query("价值", 10, "book:b03", False)["hits"])


def test_first_batch_sources_routes_and_senses(catalog):
    from reader.lexicon_check import audit

    report = audit(catalog)
    assert not report["problems"], report["problems"]
    assert report["topics"] == 21
    assert 25 <= report["books"]["b01"] and 40 <= report["books"]["b03"]
    steps = [k for group in catalog.study["routes"] for k in group["steps"]]
    assert len(steps) == len(set(steps))
    assert set(steps) == {t.id for t in catalog.terms}
    cases = {item["id"]: item for item in catalog.study["cases"]}
    assert {"machine", "distribution", "value", "price", "cost", "interest", "rent", "surplus"} <= cases.keys()
    assert [r["terms"][0] for r in cases["cost"]["readings"]] == ["t02-cost-price", "t03-cost"]
    assert "t02-cost-price" not in catalog.term_index["成本"]
    lookup = retrieval.Retrieval(catalog)
    for label, books in [("生产关系", {"b01", "b02"}), ("价格", {"b02", "b03"}),
                         ("利息", {"b02", "b03"}), ("地租", {"b02", "b03"})]:
        hits = lookup.query(label, 8, "concepts", False)["hits"]
        assert {h["book"] for h in hits if h.get("exactTerm")} == books
    for label, book in [("生产一般", "b01"), ("思维中的具体", "b01"),
                        ("边际买主", "b03"), ("成本财物", "b03")]:
        hit = lookup.query(label, 8, "concepts", False)["hits"][0]
        assert hit["kind"] == "term" and hit["book"] == book and hit["exactTerm"]
    for book in ("b01", "b03"):
        manuscript = catalog.docs[book].path.read_text(encoding="utf-8-sig").splitlines()
        for t in catalog.terms:
            if t.meta["book"] == book:
                for loc in t.meta["citations"]:
                    assert loc["doc"] == book and loc["quote"] in manuscript[loc["line"]-1], (t.id, loc)
    sample = [{"kind":"p", "text":"《自然价值》讲边际买主。生产关系。需要。"}]
    assert catalog.section_terms["b03"].seen(sample) == ["t03-marginal-buyer"]
    assert "t01-relations-of-production" in catalog.section_terms["b01"].seen(sample)


def test_invalid_study_links_do_not_replace_valid_groups(tmp_path, catalog):
    from reader.backend.study import load_study
    from types import SimpleNamespace

    valid = catalog.study["routes"][0]
    damaged = {"title":"错误词条", "steps":["t01-absent", "t02-capital"]}
    case = catalog.study["cases"][0]
    data = {"routes":[valid, damaged, valid], "cases":[case, {**case, "id":"bad",
            "readings":[case["readings"][0], case["readings"][0]]}]}
    path = tmp_path / "study.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    testlib = SimpleNamespace(terms=catalog.terms, files=set(), lexicon_problems=[])
    assert load_study(testlib, path) == {"routes":[valid], "cases":[case]}
    assert len(testlib.lexicon_problems) == 3


def test_legacy_progress_and_term_records_are_separate(tmp_path):
    store = Store(tmp_path)
    topic, term = "c21c6195963", "t02-social-time"
    before = store.set_progress(topic, {"mastery":"已经掌握", "done": True, "percent":100})
    note = store.set_note("legacy", {"doc": topic, "text": "旧版笔记", "private": True})
    store.set_progress(term, {"lookups":3, "needsPractice":True, "mastery":"尚有疑问"})
    newer = Store(tmp_path).snapshot()
    assert newer["progress"][topic] == before and newer["notes"][0] == note
    assert newer["progress"][term]["needsPractice"] is True
    assert not newer["progress"][term].get("done")
    assert "api_key" not in json.dumps(newer, ensure_ascii=False)


def test_term_preview_has_individually_removable_sources(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from reader.backend.app import make_app
    from reader.backend import tutor

    app = make_app(tmp_path)
    monkeypatch.setattr(retrieval, "qmd_models_ready", lambda: {"ready": False})
    monkeypatch.setattr(tutor, "_read_key", lambda endpoint: "")
    sent = []
    async def capture(endpoint, model, key, messages, items):
        sent.append(messages)
        yield 'event: done\ndata: {"truncated":false}\n\n'
    monkeypatch.setattr(tutor, "stream_answer", capture)
    with TestClient(app, headers={"X-Zhimo": app.state.token}) as client:
        doc = "t02-social-time"
        client.put("/api/tutor/settings",json={"base_url":"http://127.0.0.1:19999/v1","model":"local"}).raise_for_status()
        client.put("/api/progress/"+doc,json={"needsPractice":True}).raise_for_status()
        client.put("/api/notes/private",json={"private":True,"doc":doc,"kind":"note","text":"只在本机可见"}).raise_for_status()
        req = {"doc":doc,"selection":"关于社会必要劳动时间的提问","question":"请举例","passage":"这是查词时的上下文"}
        preview = client.post("/api/tutor/context",json=req).json()
        assert not sent and "只在本机可见" not in str(preview)
        assert "仍需练习" in str(preview)
        assert {"selection","passage"} <= {m["id"] for m in preview["items"]}
        assert {"term","claim","book","concept"} <= {m.get("source_kind") for m in preview["items"]}
        chosen = [m["id"] for m in preview["items"] if m.get("source_kind") == "book"]
        client.post("/api/tutor/chat",json={"preview_id":preview["preview_id"],"include":chosen}).raise_for_status()
        assert len(sent) == 1 and req["passage"] not in str(sent) and req["selection"] not in str(sent)
        assert "只在本机可见" not in str(sent) and "仍需练习" not in str(sent)
        assert "社会必要劳动时间是在现有的社会正常的生产条件下" in str(sent)
        client.put("/api/tutor/settings",json={"allow_learning":False}).raise_for_status()
        assert "仍需练习" not in str(client.post("/api/tutor/context",json=req).json())
