from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

from pipeline.l0 import extract_headings, write_l0
from pipeline.paths import book_work_dir, l0_project_dir
from pipeline.wiki import load_research_questions

SKIP_HINTS = (
    "前言",
    "序言",
    "致谢",
    "版权",
    "参考文献",
    "索引",
    "目录",
    "foreword",
    "acknowledg",
    "copyright",
    "references",
    "index",
    "contents",
)


def write_l1(slug: str) -> dict[str, Any]:
    work = book_work_dir(slug)
    md_path = work / "book.md"
    if not md_path.exists():
        raise FileNotFoundError(f"尚未提取文本: {md_path}")
    if not (work / "headings.md").exists():
        write_l0(slug)
    markdown = md_path.read_text(encoding="utf-8")
    headings = [title for _, title in extract_headings(markdown)]
    sample = markdown[:1500]
    questions = load_research_questions()
    matches = []
    skip_chapters = [title for title in headings if _is_skip(title)]
    for question in questions:
        hit_chapters = []
        score = _score(question, headings, sample, hit_chapters)
        if score <= 0:
            continue
        matches.append(
            {
                "rq_id": question["id"],
                "rq_text": question["text"],
                "chapters": hit_chapters[:8],
                "score": round(score, 3),
                "reason": f"标题/样例与 {question['id']} 的关键词重合。",
            }
        )
    matches.sort(key=lambda item: item["score"], reverse=True)
    depth = _depth(matches)
    payload = {
        "book": slug,
        "scanned_at": datetime.now().isoformat(timespec="seconds"),
        "rq_matches": matches,
        "battlefront_matches": ["政治经济学"] if matches else [],
        "domain_matches": ["political_economy"] if matches else [],
        "recommended_depth": depth,
        "skip_chapters": skip_chapters,
        "depth_rationale": _rationale(matches, depth),
        "matcher": "lexical-heading-sample",
    }
    project = l0_project_dir()
    project.mkdir(parents=True, exist_ok=True)
    out = project / f"{slug}-relevance.json"
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    (work / "relevance.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return payload


def _score(
    question: dict[str, Any],
    headings: list[str],
    sample: str,
    hit_chapters: list[str],
) -> float:
    keywords = [str(item).lower() for item in (question.get("keywords") or []) if item]
    text = (question.get("text") or "").lower()
    for token in text.replace("，", " ").replace("？", " ").split():
        if len(token) >= 2:
            keywords.append(token)
    keywords = list(dict.fromkeys(keywords))
    if not keywords:
        return 0.0
    heading_hits = 0
    for heading in headings:
        lowered = heading.lower()
        if any(key in lowered for key in keywords):
            heading_hits += 1
            hit_chapters.append(heading)
    sample_hits = sum(1 for key in keywords if key in sample.lower())
    lexical = min(1.0, heading_hits / 3)
    conceptual = min(1.0, sample_hits / max(3, len(keywords) / 3))
    return 0.6 * lexical + 0.4 * conceptual


def _depth(matches: list[dict[str, Any]]) -> str:
    strong = [item for item in matches if item["score"] >= 0.4]
    if len(strong) >= 3:
        return "L2-full"
    if strong:
        return "L2-targeted"
    if matches:
        return "L2-skim"
    return "skip"


def _rationale(matches: list[dict[str, Any]], depth: str) -> str:
    if not matches:
        return "未命中研究问题，先归档，不进入深读。"
    ids = ", ".join(item["rq_id"] for item in matches[:4])
    return f"命中 {ids}，建议深度 {depth}。"


def _is_skip(title: str) -> bool:
    lowered = title.lower()
    return any(hint in lowered for hint in SKIP_HINTS)
