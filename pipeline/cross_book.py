from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path
from typing import Any

from pipeline.paths import OUTPUT_DIR
from pipeline.schemas import CROSS_BOOK_TEMPLATE
from pipeline.validate import load_ready_packs, validate_all


def build_cross_book() -> dict[str, Any]:
    report = validate_all()
    packs = load_ready_packs()
    out_dir = OUTPUT_DIR / "cross-book"
    out_dir.mkdir(parents=True, exist_ok=True)

    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for pack in packs:
        for claim in pack.get("claims", []):
            topic = (claim.get("topic") or "未标注议题").strip() or "未标注议题"
            grouped[topic].append(
                {
                    "book_id": pack.get("book_id"),
                    "title": pack.get("title"),
                    "claim_id": claim.get("id"),
                    "proposition": claim.get("proposition"),
                    "premises": claim.get("premises") or [],
                    "scope": claim.get("scope") or "",
                    "anchors": claim.get("anchors") or [],
                }
            )

    matrix_rows = []
    conflicts = []
    for topic, items in grouped.items():
        books = {item["book_id"] for item in items}
        for item in items:
            matrix_rows.append({"topic": topic, **item})
        if len(books) >= 2:
            propositions = {item["proposition"] for item in items}
            relation = "需要人工判定"
            if len(propositions) == 1:
                relation = "表述接近，仍需核前提"
            conflicts.append(
                {
                    "topic": topic,
                    "books": sorted(books),
                    "claim_count": len(items),
                    "relation_hint": relation,
                    "claims": items,
                }
            )

    payload = {
        "ready_books": [pack.get("book_id") for pack in packs],
        "pending_books": [
            item["slug"] for item in report.get("books", []) if not item.get("ready")
        ],
        "topics": grouped,
        "conflicts": conflicts,
    }
    (out_dir / "matrix.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (out_dir / "COMPARE.md").write_text(
        _render_compare(payload, matrix_rows),
        encoding="utf-8",
    )
    return payload


def _render_compare(payload: dict[str, Any], rows: list[dict[str, Any]]) -> str:
    lines = [CROSS_BOOK_TEMPLATE.strip(), "", "## 已就绪书目", ""]
    if payload["ready_books"]:
        lines.extend(f"- {slug}" for slug in payload["ready_books"])
    else:
        lines.append("- 尚无 status=ready 的 pack.json")
    if payload["pending_books"]:
        lines.extend(["", "## 未完成蒸馏", ""])
        lines.extend(f"- {slug}" for slug in payload["pending_books"])
    lines.extend(["", "## 自动归并草稿", ""])
    if not rows:
        lines.append("完成各书 pack.json 后重新运行 `python -m pipeline cross`。")
        return "\n".join(lines) + "\n"
    lines.append("| 议题 | 书 | 立场 | 前提 | 出处 |")
    lines.append("| --- | --- | --- | --- | --- |")
    for row in rows:
        premises = "；".join(row.get("premises") or []) or "-"
        anchors = ", ".join(_anchor_label(anchor) for anchor in row.get("anchors") or []) or "-"
        proposition = (row.get("proposition") or "").replace("|", "\\|")
        lines.append(
            f"| {row['topic']} | {row['title']} | {proposition} | {premises} | {anchors} |"
        )
    lines.extend(
        [
            "",
            "## 下一步",
            "",
            "上表只按 topic 归并，不代替观点判断。请回到各书锚点核对原文，再把关系标成支持、修正、矛盾或扩展。",
            "",
        ]
    )
    return "\n".join(lines)


def _anchor_label(anchor: dict[str, Any]) -> str:
    if anchor.get("page"):
        return f"p.{anchor['page']}"
    if anchor.get("chapter"):
        return f"ch.{anchor['chapter']}"
    if anchor.get("href"):
        return str(anchor["href"])
    return "?"
