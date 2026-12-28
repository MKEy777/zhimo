from __future__ import annotations

import json
import shutil
from pathlib import Path

from pipeline.extract import extract_book
from pipeline.inspect_source import inspect_file
from pipeline.layout import PageLayout
from pipeline.paths import BOOKS_DIR, OUTPUT_DIR, WORK_DIR
from pipeline.prepare import prepare_book
from pipeline.validate import validate_pack
from tests.make_fixtures import FIXTURES, make_scanned_pdf, make_text_pdf


def setup_module() -> None:
    FIXTURES.mkdir(parents=True, exist_ok=True)
    make_text_pdf(FIXTURES / "text-book.pdf")
    make_scanned_pdf(FIXTURES / "scan-book.pdf")


def test_text_pdf_has_text_layer() -> None:
    report = inspect_file(FIXTURES / "text-book.pdf")
    assert report["kind"] == "text"
    assert report["pages"] == 2
    assert report["needs_ocr"] is False


def test_scanned_pdf_needs_ocr() -> None:
    report = inspect_file(FIXTURES / "scan-book.pdf")
    assert report["kind"] in {"scanned", "mixed"}
    assert report["needs_ocr"] is True
    assert report["force_ocr_pages"] == [1, 2]


def test_extract_text_pdf_keeps_page_marks(tmp_path: Path, monkeypatch) -> None:
    _isolate(tmp_path, monkeypatch)
    source = BOOKS_DIR / "text-book.pdf"
    shutil.copy(FIXTURES / "text-book.pdf", source)
    meta = extract_book(source)
    markdown = (WORK_DIR / meta["slug"] / "book.md").read_text(encoding="utf-8")
    assert meta.get("ocr_pages", 0) == 0
    assert "<!-- page: 1 -->" in markdown
    assert "<!-- page: 2 -->" in markdown
    assert "社会必要劳动时间" in markdown
    assert not (WORK_DIR / meta["slug"] / "pages_maas").exists()
    prepare_book(meta["slug"])
    pack = json.loads((OUTPUT_DIR / meta["slug"] / "pack.json").read_text(encoding="utf-8"))
    assert pack["status"] == "pending"


def test_extract_scanned_pdf_ocr(tmp_path: Path, monkeypatch) -> None:
    _isolate(tmp_path, monkeypatch)
    source = BOOKS_DIR / "scan-book.pdf"
    shutil.copy(FIXTURES / "scan-book.pdf", source)

    def fake_ocr(image, page: int):
        layout = PageLayout(page=page, body=[f"使用价值 第{page}页"], footnotes=[])
        meta = {
            "model": "qwen3.8-flash",
            "raw_text": layout.body[0],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            "finish_reason": "stop",
        }
        return layout, meta

    monkeypatch.setattr("pipeline.extract.ocr_page_image", fake_ocr)
    monkeypatch.setattr("pipeline.extract.maas_configured", lambda: True)
    monkeypatch.setattr(
        "pipeline.extract.maas_settings",
        lambda: {"api_key": "test", "base_url": "https://example.invalid/v1", "model": "qwen3.8-flash"},
    )
    meta = extract_book(source)
    markdown = (WORK_DIR / meta["slug"] / "book.md").read_text(encoding="utf-8")
    assert meta["ocr_pages"] == 2
    assert meta["ocr_model"] == "qwen3.8-flash"
    assert "<!-- page: 1 -->" in markdown
    assert "使用价值" in markdown
    assert (WORK_DIR / meta["slug"] / "pages_maas" / "0001.json").exists()
    assert not (WORK_DIR / meta["slug"] / "pages").exists()


def test_validate_requires_anchors(tmp_path: Path) -> None:
    pack_path = tmp_path / "pack.json"
    pack_path.write_text(
        json.dumps(
            {
                "book_id": "demo",
                "title": "demo",
                "overview": "x",
                "status": "ready",
                "claims": [
                    {
                        "id": "c1",
                        "proposition": "价值由劳动时间决定",
                        "anchors": [],
                    }
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    errors = validate_pack(pack_path)
    assert any("锚点" in item for item in errors)


def test_pending_pack_allows_empty_claims(tmp_path: Path) -> None:
    pack_path = tmp_path / "pack.json"
    pack_path.write_text(
        json.dumps(
            {
                "book_id": "demo",
                "title": "demo",
                "overview": "",
                "status": "pending",
                "claims": [],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    assert validate_pack(pack_path) == []


def test_ready_pack_quote_must_exist_in_book(tmp_path: Path, monkeypatch) -> None:
    work = tmp_path / "work"
    slug = "demo"
    (work / slug).mkdir(parents=True)
    (work / slug / "book.md").write_text("价值由社会必要劳动时间决定。", encoding="utf-8")
    monkeypatch.setattr("pipeline.validate.WORK_DIR", work)
    pack_path = tmp_path / "pack.json"
    pack_path.write_text(
        json.dumps(
            {
                "book_id": slug,
                "title": "demo",
                "overview": "价值命题",
                "status": "ready",
                "claims": [
                    {
                        "id": "c1",
                        "topic": "价值",
                        "proposition": "价值由劳动时间决定",
                        "premises": ["商品可以交换"],
                        "argument": "从交换推出劳动时间",
                        "scope": "商品生产",
                        "counter": "供求会使价格偏离",
                        "voice": "author",
                        "anchors": [
                            {
                                "chapter": 1,
                                "quote": "这句话原文里没有",
                            }
                        ],
                    }
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    errors = validate_pack(pack_path)
    assert any("quote 不在 book.md 中" in item for item in errors)


def _isolate(tmp_path: Path, monkeypatch) -> None:
    books = tmp_path / "books"
    work = tmp_path / "work"
    output = tmp_path / "output"
    books.mkdir()
    work.mkdir()
    output.mkdir()
    wiki = tmp_path / "wiki"
    wiki.mkdir()
    monkeypatch.setenv("PIPELINE_PDF_ENGINE", "pymupdf")
    monkeypatch.setattr("pipeline.paths.BOOKS_DIR", books)
    monkeypatch.setattr("pipeline.paths.WORK_DIR", work)
    monkeypatch.setattr("pipeline.paths.OUTPUT_DIR", output)
    monkeypatch.setattr("pipeline.paths.WIKI_DIR", wiki)
    monkeypatch.setattr("pipeline.inspect_source.BOOKS_DIR", books)
    monkeypatch.setattr("pipeline.extract.book_work_dir", lambda slug: work / slug)
    monkeypatch.setattr("pipeline.prepare.book_work_dir", lambda slug: work / slug)
    monkeypatch.setattr("pipeline.prepare.book_output_dir", lambda slug: output / slug)
    monkeypatch.setattr("pipeline.prepare.OUTPUT_DIR", output)
    monkeypatch.setattr("pipeline.validate.OUTPUT_DIR", output)
    monkeypatch.setattr("pipeline.wiki.WIKI_DIR", wiki)
    monkeypatch.setattr("pipeline.l0.book_work_dir", lambda slug: work / slug)
    monkeypatch.setattr("pipeline.l1.book_work_dir", lambda slug: work / slug)
    # extract/prepare import helpers that close over pipeline.paths
    import pipeline.extract as extract_mod
    import pipeline.inspect_source as inspect_mod
    import pipeline.prepare as prepare_mod

    extract_mod.book_work_dir = lambda slug: work / slug
    inspect_mod.book_work_dir = lambda slug: work / slug
    prepare_mod.book_work_dir = lambda slug: work / slug
    prepare_mod.book_output_dir = lambda slug: output / slug
    globals()["BOOKS_DIR"] = books
    globals()["WORK_DIR"] = work
    globals()["OUTPUT_DIR"] = output

    def _fake_init_wiki():
        (wiki / "01_Raw" / "reading-notes").mkdir(parents=True, exist_ok=True)
        (wiki / "03_Areas" / "research-questions").mkdir(parents=True, exist_ok=True)
        return {"vault": str(wiki)}

    def _fake_l2(slug: str, title: str):
        path = wiki / "01_Raw" / "reading-notes" / f"{slug}-L2.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"# {title}\n", encoding="utf-8")
        return path

    monkeypatch.setattr("pipeline.prepare.init_wiki", _fake_init_wiki)
    monkeypatch.setattr("pipeline.prepare.write_l2_stub", _fake_l2)
    monkeypatch.setattr("pipeline.l1.write_l0", lambda slug: {"slug": slug})
