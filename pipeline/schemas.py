from __future__ import annotations

from typing import Any

PACK_REQUIRED = ("book_id", "title", "overview", "claims")
CLAIM_REQUIRED = ("id", "proposition", "anchors")
CLAIM_READY_REQUIRED = ("id", "topic", "proposition", "premises", "argument", "scope", "counter", "voice", "anchors")
CLAIM_VOICES = {"author", "reported", "gloss"}


def empty_pack(book_id: str, title: str, source_file: str) -> dict[str, Any]:
    return {
        "book_id": book_id,
        "title": title,
        "source_file": source_file,
        "overview": "",
        "core_questions": [],
        "claims": [],
        "glossary": [],
        "open_questions": [],
        "status": "pending",
    }


def empty_claim(claim_id: str) -> dict[str, Any]:
    return {
        "id": claim_id,
        "topic": "",
        "proposition": "",
        "premises": [],
        "argument": "",
        "scope": "",
        "counter": "",
        "voice": "author",
        "anchors": [],
    }


CROSS_BOOK_TEMPLATE = """# 跨书观点对比

## 议题

## 分歧矩阵

| 议题 | 书 | 立场 | 前提 | 出处 |
| --- | --- | --- | --- | --- |

## 支持 / 修正 / 矛盾 / 扩展

## 不可通约的前提

## 待核对原文
"""
