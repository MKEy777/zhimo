from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from pipeline import cli, search
from pipeline.tools import which_qmd


@pytest.mark.skipif(not which_qmd(), reason="requires an installed QMD CLI")
def test_index_and_lex_search_chinese_reader(tmp_path: Path, monkeypatch) -> None:
    work = tmp_path / "work"
    wiki = tmp_path / "wiki"
    output = tmp_path / "output"
    monkeypatch.setattr(search, "ROOT", tmp_path)
    monkeypatch.setattr(search, "QMD_DIR", tmp_path / ".qmd")
    monkeypatch.setattr(search, "WORK_DIR", work)
    monkeypatch.setattr(search, "WIKI_DIR", wiki)
    monkeypatch.setattr(search, "OUTPUT_DIR", output)

    reader = output / "cross-book"
    for path in (
        work / "原书" / "book.md",
        wiki / "概念.md",
        reader / "十书综合精华.md",
        reader / "reader" / "00-导言.md",
        reader / "reader" / "13-章.md",
        reader / "reader" / "_meta" / "01-冻结.md",
        reader / "analysis.md",
    ):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"# {path.stem}\n\n市场调查\n", encoding="utf-8")

    assert search.qmd_index()["updated"]
    results = search.qmd_search('"市场调查"', limit=10, lex=True)
    assert "qmd://books/原书/book.md" in results
    assert "qmd://wiki/概念.md" in results
    assert "qmd://reader/十书综合精华.md" in results
    assert "qmd://reader/reader/00-导言.md" in results
    assert "qmd://reader/reader/13-章.md" in results
    assert "冻结" not in results
    assert "analysis.md" not in results

    (wiki / "概念.md").write_text("# 概念\n\n价格调查\n", encoding="utf-8")
    search.qmd_index()
    assert "qmd://wiki/概念.md" in search.qmd_search("价格调查", lex=True)


def test_index_retries_until_embeddings_are_complete(monkeypatch) -> None:
    calls = []
    status = "Documents\n  Total:    5 files indexed\n  Vectors:  20 embedded\n"

    def run(binary, args, cwd, check=True):
        calls.append(args)
        if args == ["embed", "--timeout", "30"]:
            return subprocess.CompletedProcess(args, 1, "Model: embeddinggemma\n", "Session expired\n")
        if args == ["status"] and ["embed", "--timeout", "60"] not in calls:
            return subprocess.CompletedProcess(args, 0, status + "  Pending:  1 need embedding\n", "")
        return subprocess.CompletedProcess(args, 0, status, "")

    monkeypatch.setattr(search, "_run", run)
    assert search._embed(["qmd"])[0] == status
    assert calls == [["embed", "--timeout", "30"], ["status"], ["embed", "--timeout", "60"], ["status"]]


def test_index_fails_when_embed_reports_success_with_pending_documents(monkeypatch) -> None:
    def run(binary, args, cwd, check=True):
        return subprocess.CompletedProcess(args, 0, "  Total: 5 files indexed\n  Pending: 2 need embedding\n", "")

    monkeypatch.setattr(search, "_run", run)
    with pytest.raises(RuntimeError, match="仍有 2 项等待向量化"):
        search._embed(["qmd"])


def test_default_search_surfaces_qmd_failure(monkeypatch, capsys) -> None:
    def run(argv, **kwargs):
        assert argv[1] == "query"
        assert argv[-2:] == ["--", "市场调查"]
        return subprocess.CompletedProcess(argv, 1, "", "reranker initialization failed")

    monkeypatch.setattr(search, "_qmd", lambda: ["qmd"])
    monkeypatch.setattr(search.subprocess, "run", run)
    assert cli.cmd_search("市场调查", 8) == 1
    assert "reranker initialization failed" in capsys.readouterr().err


def test_hybrid_search_shows_concept_and_verified_source_beyond_top_three(tmp_path, monkeypatch):
    monkeypatch.setattr(search, "WORK_DIR", tmp_path / "work")
    monkeypatch.setattr(search, "WIKI_DIR", tmp_path / "wiki")
    monkeypatch.setattr(search, "OUTPUT_DIR", tmp_path / "output")
    concept = search.WIKI_DIR / "02_Wiki/concepts/成本.md"
    chapter = search.OUTPUT_DIR / "cross-book/reader/01-成本.md"
    source = search.WORK_DIR / "甲/book.md"
    pack = search.OUTPUT_DIR / "甲/pack.json"
    for path in (concept, chapter, source, pack):
        path.parent.mkdir(parents=True, exist_ok=True)
    quote = "成本也可以用放棄的機會來衡量。"
    chapter.write_text(f"# 例子\n\n机会成本的定义见「{quote}」", encoding="utf-8")
    concept.write_text(
        "---\naliases: [机会成本]\nsources: [{book: 甲}]\n---\n# 成本\n\n机会成本的定义。",
        encoding="utf-8",
    )
    source.write_text(f"# 封面\n\n前言\n\n{quote}\n", encoding="utf-8")
    claim = {
        "topic": "成本", "proposition": "用放弃的机会衡量成本。",
        "anchors": [{"quote": "机会成本的错误引文"}, {"quote": quote}],
    }
    pack.write_text(json.dumps({"book_id": "甲", "status": "ready", "claims": [claim]}), encoding="utf-8")
    files = [
        "books/乙/book.md", "wiki/02_Wiki/concepts/其他.md", "reader/reader/01-成本.md",
        "wiki/02_Wiki/concepts/成本.md", "books/甲/book.md",
    ]
    hits = [
        {"file": f"qmd://{file}", "score": 0.5, "line": 1, "docid": "#123456", "title": Path(file).stem}
        for file in files
    ]

    def run(binary, args, cwd):
        assert args[0] == "query"
        return subprocess.CompletedProcess(args, 0, json.dumps(hits), "")

    monkeypatch.setattr(search, "_qmd", lambda: ["qmd"])
    monkeypatch.setattr(search, "_run", run)
    result = search.qmd_search("机会成本", limit=3)
    assert result.count("qmd://") == 3
    assert "qmd://reader/reader/01-成本.md:3" in result
    assert "qmd://wiki/02_Wiki/concepts/成本.md:7" in result
    assert "qmd://books/甲/book.md:5" in result
    assert result.endswith(quote)
    assert "错误引文" not in result
