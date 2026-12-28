from __future__ import annotations

from pathlib import Path

from pipeline.l0 import extract_headings, write_l0
from pipeline.l1 import write_l1
from tests.test_pipeline import _isolate


def test_l0_and_l1_from_markdown(tmp_path: Path, monkeypatch) -> None:
    _isolate(tmp_path, monkeypatch)
    from pipeline.paths import WORK_DIR

    slug = "demo-book"
    work = WORK_DIR / slug
    work.mkdir()
    (work / "book.md").write_text(
        "# 价值与价格\n\n## 第一章 价值\n\n商品的价值由社会必要劳动时间决定。\n",
        encoding="utf-8",
    )
    (work / "extract.json").write_text('{"title": "demo", "source_file": "demo.html"}', encoding="utf-8")
    headings = extract_headings((work / "book.md").read_text(encoding="utf-8"))
    assert any("价值" in title for _, title in headings)
    meta = write_l0(slug)
    assert meta["chars"] > 10
    assert (work / "headings.md").exists()
    relevance = write_l1(slug)
    assert relevance["book"] == slug
    assert relevance["rq_matches"]
    assert (work / "relevance.json").exists()
