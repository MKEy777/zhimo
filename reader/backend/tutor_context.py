"""Build and retain the exact material offered in each tutor preview."""
from __future__ import annotations

import math
import re
import secrets
import time
from collections import OrderedDict
from dataclasses import dataclass
from threading import Lock

from pydantic import BaseModel, Field


PREVIEW_SECONDS = 20 * 60
PREVIEW_LIMIT = 64
SEARCH_LIMIT = 8
NOTE_LABELS = {"note": "笔记", "question": "疑问", "answer": "自测作答", "essay": "札记"}
COMMON_TERMS = set("什么 如何 怎样 请问 解释 讲解 对比 比较 这段 这里 这个 一下 是否 哪些 我们 以及 作者 内容 有关 问题".split())


class HistoryInput(BaseModel):
    role: str
    content: str = Field(max_length=1600)


class ContextInput(BaseModel):
    doc: str = Field(default="", max_length=500)
    question: str = Field(min_length=1, max_length=4000)
    selection: str = Field(default="", max_length=2400)
    passage: str = Field(default="", max_length=1200)
    history: list[HistoryInput] = Field(default_factory=list, max_length=8)


class ChatInput(BaseModel):
    preview_id: str = Field(min_length=1, max_length=80)
    include: list[str] = Field(max_length=40)


@dataclass(frozen=True)
class Material:
    id: str
    kind: str
    title: str
    text: str
    doc: str = ""
    ref: int | None = None
    i: int | None = None
    source_kind: str = ""
    unit: str = ""
    line: int | None = None
    note_id: str = ""

    def public(self) -> dict:
        result = dict(id=self.id, kind=self.kind, title=self.title, text=self.text)
        if self.ref is not None:
            result.update(self.citation())
        return result

    def citation(self) -> dict:
        return dict(ref=self.ref, doc=self.doc, i=self.i, title=self.title,
                    source_kind=self.source_kind, unit=self.unit, line=self.line)

    def for_model(self) -> dict:
        labels = {"evidence": "可转述资料", "selection": "用户提供的阅读片段", "note": "用户的学习记录",
                  "progress": "用户的阅读记录", "history": "此前的对话", "preference": "用户的导师偏好"}
        result = {"类型": labels[self.kind], "标题": self.title, "内容": self.text}
        if self.ref is not None:
            result["编号"] = self.ref
            if self.source_kind == "book":
                result["类型"] = "书中证据"
            if self.unit:
                result["位置"] = self.unit
        return result


@dataclass(frozen=True)
class Preview:
    question: str
    items: tuple[Material, ...]
    settings: tuple
    created: float


class PreviewCache:
    def __init__(self) -> None:
        self._items: OrderedDict[str, Preview] = OrderedDict()
        self._lock = Lock()

    def save(self, question: str, items: tuple[Material, ...], settings: tuple) -> str:
        preview_id = secrets.token_urlsafe(24)
        with self._lock:
            self._items[preview_id] = Preview(question, items, settings, time.monotonic())
            while len(self._items) > PREVIEW_LIMIT:
                self._items.popitem(last=False)
        return preview_id

    def find(self, preview_id: str) -> Preview | None:
        with self._lock:
            preview = self._items.get(preview_id)
            if preview and time.monotonic() - preview.created >= PREVIEW_SECONDS:
                del self._items[preview_id]
                return None
            return preview


def _clean(value: object, limit: int) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _terms(value: str) -> set[str]:
    terms = set(re.findall(r"[a-z0-9_]{2,}", value.lower()))
    for part in re.findall(r"[\u3400-\u9fff]{2,}", value):
        terms.update(part[i:i + 2] for i in range(len(part) - 1))
    return terms - COMMON_TERMS


def evidence_materials(results: list[dict]) -> list[Material]:
    items: list[Material] = []
    seen = set()
    for hit in results[:SEARCH_LIMIT]:
        doc = hit.get("doc")
        i = hit.get("i")
        text = hit.get("text")
        if not isinstance(doc, str) or not doc or type(i) is not int or i < 0:
            continue
        source = (doc, i, _clean(hit.get("kind"), 30))
        if not isinstance(text, str) or not text.strip() or source in seen:
            continue
        seen.add(source)
        ref = len(items) + 1
        items.append(Material(
            id=f"evidence-{ref}", kind="evidence", title=_clean(hit.get("title"), 160) or doc,
            text=text[:600], doc=doc, ref=ref, i=i, source_kind=_clean(hit.get("kind"), 30),
            unit=_clean(hit.get("unit"), 160), line=hit.get("line") if type(hit.get("line")) is int else None,
        ))
    return items


def _note_material(note: dict, item_id: str) -> Material | None:
    kind = note.get("kind")
    note_id = note.get("id")
    if note.get("private") or note.get("deleted") or kind not in NOTE_LABELS or not isinstance(note_id, str):
        return None
    title = _clean(note.get("title"), 120)
    text = _clean(note.get("text"), 500)
    quote = _clean(note.get("quote"), 180)
    if quote:
        text = f"{text}\n\n笔记中的摘录：{quote}".strip()
    if not text and not title:
        return None
    label = NOTE_LABELS[kind]
    return Material(item_id, "note", f"{label} · {title}" if title else label, text,
                    doc=_clean(note.get("doc"), 500), note_id=note_id)


def _progress_material(value: dict, review: dict, doc: str, title: str, index: int) -> Material | None:
    fields = []
    percent = value.get("percent")
    if type(percent) in (int, float) and math.isfinite(percent):
        fields.append(f"已读 {max(0, min(100, percent)):.0f}%")
    mastery = _clean(value.get("mastery"), 40)
    mastery_labels = {"none": "未标记", "unread": "未读", "learning": "学习中", "review": "待复习",
                      "familiar": "已熟悉", "understood": "已理解", "mastered": "已掌握"}
    if mastery:
        fields.append(f"掌握标记 {mastery_labels.get(mastery, mastery)}")
    if value.get("done"):
        fields.append("已读完")
    if value.get("reread"):
        fields.append("标记为重读")
    if value.get("needsPractice"):
        fields.append("读者自评为仍需练习")
    due = review.get("due")
    if review.get("enabled") and type(due) in (int, float) and due > 0:
        fields.append("待复习" if due <= time.time() * 1000 else "已设复习提醒")
    if fields:
        return Material(f"progress-{index}", "progress", f"阅读进度 · {title}", " · ".join(fields), doc=doc)
    return None


def learning_materials(snapshot: dict, data: ContextInput, evidence: list[Material]) -> list[Material]:
    terms = _terms(f"{data.question[:400]} {data.selection[:300]}")
    relevant_docs = {item.doc: item.title for item in evidence}
    if data.doc:
        relevant_docs.setdefault(data.doc, "当前阅读")
    candidates = []
    for note in snapshot.get("notes", []):
        item = _note_material(note, "")
        if not item:
            continue
        overlap = len(terms & _terms(f"{item.title} {item.text}"))
        current = bool(data.doc) and item.doc == data.doc
        if not current and overlap < (1 if item.doc in relevant_docs else 3):
            continue
        updated = note.get("updated", 0)
        if type(updated) not in (int, float):
            updated = 0
        candidates.append((overlap, current, updated, note))
    candidates.sort(key=lambda entry: entry[:3], reverse=True)

    progress = snapshot.get("progress", {})
    reviews = snapshot.get("reviews", {})
    ordered_docs = dict.fromkeys([data.doc, *(item.doc for item in evidence)])
    items: list[Material] = []
    for doc in ordered_docs:
        if doc:
            value = progress.get(doc, {})
            review = reviews.get(doc, {}) if isinstance(reviews, dict) else {}
            item = _progress_material(value, review, doc, relevant_docs[doc], len(items) + 1)
            if item:
                items.append(item)
            if len(items) == 3:
                break
    notes = [_note_material(candidate[3], f"note-{i}") for i, candidate in enumerate(candidates[:5], 1)]
    items.extend(note for note in notes if note is not None)
    return items


def notes_still_public(items: tuple[Material, ...], snapshot: dict) -> bool:
    notes = {note.get("id"): note for note in snapshot.get("notes", [])}
    return all(not item.note_id or _note_material(notes.get(item.note_id, {}), item.id) == item for item in items)


def history_materials(history: list[HistoryInput]) -> list[Material]:
    items = []
    for index, message in enumerate(history, 1):
        if message.role not in {"user", "assistant"} or not message.content.strip():
            continue
        title = "此前的提问" if message.role == "user" else "此前的答复"
        content = message.content
        if message.role == "assistant":
            content = re.sub(r"〔\d+〕", "", content)
        items.append(Material(f"history-{index}", "history", title, content.strip()))
    return items
