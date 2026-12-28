"""SQLite storage and HTTP endpoints for local reader data."""

from __future__ import annotations

import json
import math
import re
import sqlite3
import stat
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import date, datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from uuid import uuid4
from weakref import WeakValueDictionary

from fastapi import APIRouter, Body, HTTPException, Request
from fastapi.responses import FileResponse, Response
from fastapi.routing import APIRoute
from pydantic import BaseModel


_APPLICATION_ID = 0x5A4D5244
# Version 1 stores learning data. Version 2 adds tutor conversations.
_MIGRATIONS = (
    {"settings": "key", "progress": "doc", "reviews": "doc", "notes": "id", "sessions": "id"},
    {"conversations": "id"},
)
_SCHEMA_VERSION = len(_MIGRATIONS)
_KEY_COLUMN = {table: key for step in _MIGRATIONS for table, key in step.items()}
_DAILY_NAME = re.compile(r"daily-([0-9]{4}-[0-9]{2}-[0-9]{2})\.sqlite3")
_BACKUP_NAME = re.compile(
    r"(?:daily-[0-9]{4}-[0-9]{2}-[0-9]{2}|"
    r"(?:manual|pre-upgrade|pre-restore|import)-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12})\.sqlite3"
)
_FOLDER_LOCKS = WeakValueDictionary()
_LOCKS_GUARD = Lock()


class InvalidData(ValueError):
    """The input cannot be stored or restored as reader data."""


class MissingData(LookupError):
    """The requested note or backup does not exist."""


class NoteConflict(Exception):
    """Editing started before another window saved the same note."""


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _today() -> date:
    return date.today()


def _folder_lock(folder: Path):
    with _LOCKS_GUARD:
        lock = _FOLDER_LOCKS.get(folder)
        if lock is None:
            lock = Lock()
            _FOLDER_LOCKS[folder] = lock
        return lock


@contextmanager
def _connect(path: Path, *, read_only: bool = False, immutable: bool = False) -> Iterator[sqlite3.Connection]:
    target = str(path)
    if read_only or immutable:
        target = path.as_uri() + ("?mode=ro&immutable=1" if immutable else "?mode=ro")
    db = sqlite3.connect(target, uri=read_only or immutable, timeout=10, isolation_level=None)
    try:
        db.execute("PRAGMA trusted_schema = OFF")
        yield db
    finally:
        db.close()


def _table_sql(table: str, key: str) -> str:
    return f"CREATE TABLE {table} ({key} TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL)"


def _schema_version(db: sqlite3.Connection, *, allow_empty: bool = False) -> int:
    application_id = db.execute("PRAGMA application_id").fetchone()[0]
    version = db.execute("PRAGMA user_version").fetchone()[0]
    actual = db.execute("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL").fetchall()
    if allow_empty and application_id == 0 and version == 0 and not actual:
        return 0
    if application_id != _APPLICATION_ID or not 1 <= version <= _SCHEMA_VERSION:
        raise InvalidData("Unsupported reader database format")
    expected = {
        ("table", table, _table_sql(table, key))
        for step in _MIGRATIONS[:version]
        for table, key in step.items()
    }
    if set(actual) != expected:
        raise InvalidData("Reader database schema is invalid")
    return version


def _migrate(db: sqlite3.Connection, version: int) -> None:
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute(f"PRAGMA application_id = {_APPLICATION_ID}")
        for new_version, step in enumerate(_MIGRATIONS[version:], start=version + 1):
            for table, key in step.items():
                db.execute(_table_sql(table, key))
            db.execute(f"PRAGMA user_version = {new_version}")


def _check_key(key: str) -> None:
    if not isinstance(key, str):
        raise InvalidData("JSON object keys must be strings")
    try:
        key.encode("utf-8")
    except UnicodeError as error:
        raise InvalidData("JSON object keys must be valid UTF-8") from error
    normalized = re.sub(r"[^a-z0-9]", "", key.casefold())
    if normalized.endswith(("apikey", "apikeys")):
        raise InvalidData("API keys cannot be stored in reader data")


def _check_json_keys(value: object) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            _check_key(key)
            _check_json_keys(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _check_json_keys(item)


def _encode(value: object) -> str:
    try:
        _check_json_keys(value)
        data = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        data.encode("utf-8")
        return data
    except InvalidData:
        raise
    except (TypeError, ValueError, RecursionError) as error:
        raise InvalidData("Reader data must be valid UTF-8 JSON") from error


def _get(db: sqlite3.Connection, table: str, key: str) -> dict | None:
    row = db.execute(f"SELECT data FROM {table} WHERE {_KEY_COLUMN[table]} = ?", (key,)).fetchone()
    return json.loads(row[0]) if row else None


def _all(db: sqlite3.Connection, table: str) -> dict:
    key = _KEY_COLUMN[table]
    rows = db.execute(f"SELECT {key}, data FROM {table} ORDER BY {key}")
    return {name: json.loads(data) for name, data in rows}


def _save(db: sqlite3.Connection, table: str, key: str, value: object) -> None:
    column = _KEY_COLUMN[table]
    db.execute(
        f"INSERT INTO {table} ({column}, data) VALUES (?, ?) "
        f"ON CONFLICT ({column}) DO UPDATE SET data = excluded.data",
        (key, _encode(value)),
    )


def _finite_number(value: object) -> bool:
    return type(value) is int or (type(value) is float and math.isfinite(value))


def _validate_progress(progress: dict) -> None:
    if "percent" in progress:
        percent = progress["percent"]
        if not _finite_number(percent) or not 0 <= percent <= 100:
            raise InvalidData("Progress percent must be between 0 and 100")
    if not _finite_number(progress.get("updated")):
        raise InvalidData("Progress updated must be a Unix timestamp in milliseconds")


def _validate_session(session: dict) -> None:
    if not isinstance(session.get("id"), str) or not session["id"]:
        raise InvalidData("Session id must be a non-empty string")
    if not isinstance(session.get("doc"), str):
        raise InvalidData("Session doc must be a string")
    try:
        day = session["date"]
        if date.fromisoformat(day).isoformat() != day:
            raise ValueError
    except (KeyError, ValueError, TypeError) as error:
        raise InvalidData("Session date must use YYYY-MM-DD") from error
    for field in ("seconds", "chars"):
        value = session.get(field)
        if not _finite_number(value) or value < 0:
            raise InvalidData(f"Session {field} must be a non-negative number")


def _validate_note(note: dict) -> None:
    for field in ("doc", "kind", "text", "quote", "title"):
        if not isinstance(note.get(field, ""), str):
            raise InvalidData(f"Note {field} must be a string")
    tags = note.get("tags", [])
    if not isinstance(tags, list) or any(not isinstance(tag, str) for tag in tags):
        raise InvalidData("Note tags must be an array of strings")
    for field in ("private", "deleted"):
        if not isinstance(note.get(field, False), bool):
            raise InvalidData(f"Note {field} must be a boolean")


def _validate_conversation(conversation: dict) -> None:
    messages = conversation.get("messages", [])
    if not isinstance(messages, list) or any(not isinstance(message, dict) for message in messages):
        raise InvalidData("Conversation messages must be an array of objects")


def _validated_backup(db: sqlite3.Connection) -> int:
    try:
        version = _schema_version(db)
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise InvalidData("Reader backup is corrupt")
        validators = {
            "progress": _validate_progress,
            "notes": _validate_note,
            "sessions": _validate_session,
            "conversations": _validate_conversation,
        }
        for step in _MIGRATIONS[:version]:
            for table, column in step.items():
                rows = db.execute(f"SELECT {column}, data FROM {table}")
                for key, data in rows:
                    value = json.loads(data)
                    _encode(value)
                    if not isinstance(key, str):
                        raise InvalidData("Reader backup contains an invalid record key")
                    if table == "settings":
                        _check_key(key)
                    elif not isinstance(value, dict) or value.get(column) != key:
                        raise InvalidData("Reader backup contains an invalid record")
                    elif table in validators:
                        validators[table](value)
        return version
    except InvalidData:
        raise
    except (sqlite3.DatabaseError, ValueError, TypeError, RecursionError) as error:
        raise InvalidData("Invalid reader backup") from error


def _backup_stat(path: Path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    reparse = getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    if stat.S_ISREG(info.st_mode) and not reparse and info.st_nlink == 1:
        return info
    return None


def _backup_info(path: Path, info) -> dict:
    return {"name": path.name, "size": info.st_size, "created": info.st_mtime_ns // 1_000_000}


class Store:
    def __init__(self, folder: Path):
        self.folder = Path(folder).resolve()
        self.folder.mkdir(parents=True, exist_ok=True)
        self.database = self.folder / "reader.sqlite3"
        self.backup_dir = self.folder / "backups"
        self.backup_dir.mkdir(exist_ok=True)
        if self.backup_dir.resolve() != self.backup_dir:
            raise InvalidData("The backup directory must be inside the reader data directory")
        self._lock = _folder_lock(self.folder)
        self._note_writers: dict[str, tuple[str, int]] = {}
        with self._lock, _connect(self.database) as db:
            version = _schema_version(db, allow_empty=True)
            if version < _SCHEMA_VERSION:
                if version:
                    self._write_backup(self._new_backup_path("pre-upgrade"))
                _migrate(db, version)
            self._daily_backup(_today())

    @contextmanager
    def _transaction(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        with self._lock, _connect(self.database) as db, db:
            # The local server can stay open for days between browser visits.
            # Take the new day's snapshot before its first transaction.
            today = _today()
            if self._last_daily != today:
                self._daily_backup(today)
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db

    @staticmethod
    def _snapshot(db: sqlite3.Connection) -> dict:
        return {
            "settings": _all(db, "settings"),
            "progress": _all(db, "progress"),
            "notes": list(_all(db, "notes").values()),
            "sessions": list(_all(db, "sessions").values()),
            "reviews": _all(db, "reviews"),
        }

    def snapshot(self) -> dict:
        with self._transaction() as db:
            return self._snapshot(db)

    def settings(self) -> dict:
        with self._transaction() as db:
            return _all(db, "settings")

    def set_settings(self, patch: dict) -> dict:
        with self._transaction(write=True) as db:
            for key, value in patch.items():
                _check_key(key)
                _save(db, "settings", key, value)
            return _all(db, "settings")

    def set_progress(self, doc: str, patch: dict) -> dict:
        with self._transaction(write=True) as db:
            previous = _get(db, "progress", doc) or {}
            progress = {**previous, "updated": _now_ms(), **patch, "doc": doc}
            if (isinstance(previous.get("pos"), dict) and isinstance(patch.get("pos"), dict)
                    and not {"doc", "i"}.issubset(patch["pos"])):
                progress["pos"] = {**previous["pos"], **patch["pos"]}
            _validate_progress(progress)
            _save(db, "progress", doc, progress)
            return progress

    def set_review(self, doc: str, patch: dict) -> dict:
        with self._transaction(write=True) as db:
            previous = _get(db, "reviews", doc) or {}
            review = {**previous, **patch, "doc": doc}
            if review.pop("completed", False) is True:
                history = previous.get("history")
                review["history"] = [*(history if isinstance(history, list) else []), _now_ms()]
            _save(db, "reviews", doc, review)
            return review

    def record_session(self, session: dict) -> dict:
        _validate_session(session)
        session_id = session["id"]
        with self._transaction(write=True) as db:
            previous = _get(db, "sessions", session_id) or {}
            saved = {**previous, **session}
            for field in ("seconds", "chars"):
                saved[field] = max(previous.get(field, 0), session[field])
            _save(db, "sessions", session_id, saved)
            return saved

    def statistics(self) -> dict:
        with self._transaction() as db:
            sessions = _all(db, "sessions").values()
        grouped = {}
        total = {"seconds": 0, "chars": 0, "sessions": 0}
        for session in sessions:
            date_key = session["date"]
            day = grouped.setdefault(date_key, {"date": date_key, "seconds": 0, "chars": 0, "sessions": 0})
            day["sessions"] += 1
            total["sessions"] += 1
            for key in ("seconds", "chars"):
                day[key] += session[key]
                total[key] += session[key]
        return {"days": [grouped[key] for key in sorted(grouped)], "total": total}

    def notes(self) -> list[dict]:
        with self._transaction() as db:
            return list(_all(db, "notes").values())

    def set_note(self, note_id: str, patch: dict) -> dict:
        with self._transaction(write=True) as db:
            now = _now_ms()
            previous = _get(db, "notes", note_id)
            patch = dict(patch)
            writer = patch.pop("_writer", None)
            sequence = patch.pop("_sequence", None)
            if writer is not None:
                if not isinstance(writer, str) or len(writer) > 80 or type(sequence) is not int:
                    raise InvalidData("Invalid note writer")
                owner, last = self._note_writers.get(note_id, ("", 0))
                if previous and owner == writer and sequence <= last:
                    return previous
                if previous and owner != writer and patch.get("updated") != previous.get("updated"):
                    raise NoteConflict()
            previous = previous or {
                "doc": "", "kind": "note", "text": "", "quote": "", "loc": {},
                "tags": [], "private": False, "deleted": False, "title": "", "created": now,
            }
            stamp = max(now, previous.get("updated", 0) + 1)
            note = {**previous, **patch, "id": note_id, "created": previous.get("created", now), "updated": stamp}
            _validate_note(note)
            _save(db, "notes", note_id, note)
            if writer is None:
                self._note_writers.pop(note_id, None)
            else:
                self._note_writers[note_id] = (writer, sequence)
            return note

    def delete_note(self, note_id: str) -> dict:
        with self._transaction(write=True) as db:
            note = _get(db, "notes", note_id)
            if note is None:
                raise MissingData("Note not found")
            if not note.get("deleted", False):
                note.update(deleted=True, updated=_now_ms())
                _save(db, "notes", note_id, note)
                self._note_writers.pop(note_id, None)
            return note

    def keep_conflicting_draft(self, note_id: str, draft: dict) -> dict:
        """Save an explicit, separate private copy, never overwrite the other window."""
        with self._transaction(write=True) as db:
            current = _get(db, "notes", note_id)
            if not current:
                raise MissingData("原笔记已不存在，请先复制草稿。")
            now = _now_ms()
            copy = {k: v for k, v in draft.items() if k in {
                "doc", "title", "text", "tags", "quote", "loc", "parts", "kind"
            }}
            _validate_note(copy)
            copy.update(id=str(uuid4()), updated=now, created=now, private=True, deleted=False,
                        title=(copy.get("title") or "未命名笔记") + " · 副本")
            # A copy cannot occupy the same chapter answer or writing slot.
            if copy.get("kind") in {"answer", "essay", "bookmark"}:
                copy["kind"] = "note"
            _save(db, "notes", copy["id"], copy)
            return {"current": current, "copy": copy}

    def conversations(self) -> list[dict]:
        with self._transaction() as db:
            return list(_all(db, "conversations").values())

    def set_conversation(self, conversation_id: str, data: dict) -> dict:
        conversation = {**data, "id": conversation_id}
        _validate_conversation(conversation)
        with self._transaction(write=True) as db:
            _save(db, "conversations", conversation_id, conversation)
            return conversation

    def delete_conversation(self, conversation_id: str) -> dict:
        with self._transaction(write=True) as db:
            db.execute("DELETE FROM conversations WHERE id = ?", (conversation_id,))
        return {"id": conversation_id, "deleted": True}

    def export_data(self) -> dict:
        with self._transaction() as db:
            data = self._snapshot(db)
            data["conversations"] = list(_all(db, "conversations").values())
            return data

    @contextmanager
    def _temporary_backup(self) -> Iterator[Path]:
        with NamedTemporaryFile(dir=self.backup_dir, suffix=".tmp", delete=False) as file:
            path = Path(file.name)
        try:
            yield path
        finally:
            path.unlink(missing_ok=True)

    def _new_backup_path(self, kind: str) -> Path:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        return self.backup_dir / f"{kind}-{stamp}-{uuid4().hex[:12]}.sqlite3"

    def _write_backup(self, path: Path) -> dict:
        with self._temporary_backup() as temporary:
            with _connect(self.database, read_only=True) as source, _connect(temporary) as destination:
                source.backup(destination)
            temporary.replace(path)
        return _backup_info(path, path.stat())

    def _daily_backup(self, today: date) -> None:
        daily = self.backup_dir / f"daily-{today.isoformat()}.sqlite3"
        if _backup_stat(daily) is None:
            self._write_backup(daily)
        # Retain fourteen actual snapshots, including for occasional readers.
        snapshots = [path for path in self.backup_dir.iterdir()
                     if _DAILY_NAME.fullmatch(path.name) and _backup_stat(path) is not None]
        for path in sorted(snapshots, key=lambda p: p.name, reverse=True)[14:]:
            path.unlink()
        self._last_daily = today

    def _require_backup(self, name: str) -> Path:
        if not _BACKUP_NAME.fullmatch(name):
            raise MissingData("Backup not found")
        path = self.backup_dir / name
        if _backup_stat(path) is None:
            raise MissingData("Backup not found")
        return path

    def backups(self) -> list[dict]:
        with self._lock:
            result = []
            for path in self.backup_dir.iterdir():
                if _BACKUP_NAME.fullmatch(path.name) and (info := _backup_stat(path)) is not None:
                    result.append(_backup_info(path, info))
        return sorted(result, key=lambda item: (item["created"], item["name"]), reverse=True)

    def create_backup(self) -> dict:
        with self._lock:
            return self._write_backup(self._new_backup_path("manual"))

    def backup_file(self, name: str) -> Path:
        with self._lock:
            return self._require_backup(name)

    def preview_backup(self, name: str) -> dict:
        with self._lock, _connect(self._require_backup(name), immutable=True) as source:
            version = _validated_backup(source)
            counts = {
                table: source.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                for table in ("notes", "progress")
            }
            counts["conversations"] = (
                source.execute("SELECT COUNT(*) FROM conversations").fetchone()[0] if version >= 2 else 0
            )
            return counts

    def _restore_from(self, source: sqlite3.Connection) -> dict:
        previous = self._write_backup(self._new_backup_path("pre-restore"))
        with _connect(self.database) as destination:
            source.backup(destination)
        self._note_writers.clear()
        return previous

    def restore_backup(self, name: str) -> dict:
        with self._lock, _connect(self._require_backup(name), immutable=True) as source:
            version = _validated_backup(source)
            if version == _SCHEMA_VERSION:
                previous = self._restore_from(source)
            else:
                with self._temporary_backup() as temporary, _connect(temporary) as upgraded:
                    source.backup(upgraded)
                    _migrate(upgraded, version)
                    previous = self._restore_from(upgraded)
            return {"restored": name, "backup": previous}

    def import_backup(self, data: bytes) -> dict:
        with self._lock, self._temporary_backup() as temporary:
            temporary.write_bytes(data)
            with _connect(temporary, immutable=True) as source:
                _validated_backup(source)
                page_size = source.execute("PRAGMA page_size").fetchone()[0]
                page_count = source.execute("PRAGMA page_count").fetchone()[0]
                if len(data) != page_size * page_count:
                    raise InvalidData("Upload must contain one complete reader backup")
            path = self._new_backup_path("import")
            temporary.replace(path)
            return _backup_info(path, path.stat())


_NOTE_KINDS = {
    "underline": "划线", "double": "定义", "highlight": "重点", "star": "收藏", "bookmark": "书签",
    "question": "疑问", "note": "批注", "essay": "独立分析", "answer": "自测", "correction": "纠错",
}


def _markdown(notes: list[dict], document_title: Callable[[str], str] | None = None) -> str:
    sections = ["# 知墨笔记"]
    for note in notes:
        if note.get("deleted", False):
            continue
        kind = _NOTE_KINDS.get(note.get("kind", ""), "笔记")
        title = " ".join(note.get("title", "").split()) or kind
        doc = note.get("doc", "")
        source = (document_title(doc) if document_title else "") or doc
        loc = note.get("loc") or {}
        if isinstance(loc, dict):
            if loc.get("unit"):
                source += " · " + str(loc["unit"])
            if type(loc.get("i")) is int:
                source += f" · 第 {loc['i'] + 1} 段"
        info = [kind]
        if note.get("private"):
            info.append("私密")
        stamp = note.get("created")
        if _finite_number(stamp) and 0 < stamp < 253402214400000:
            info.append(datetime.fromtimestamp(stamp / 1000).strftime("%Y-%m-%d %H:%M"))
        lines = [f"## {title}", "**来源** " + source, " · ".join(info)]
        if note.get("tags"):
            lines.append("**标签** " + "、".join(note["tags"]))
        if note.get("quote"):
            lines.append("\n".join(f"> {line}" for line in note["quote"].splitlines()))
        if note.get("text"):
            lines.append(note["text"])
        sections.append("\n\n".join(lines))
    return "\n\n".join(sections) + "\n"


class _StoreRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def store_handler(request: Request) -> Response:
            try:
                return await handle(request)
            except MissingData as error:
                raise HTTPException(status_code=404, detail=str(error)) from error
            except NoteConflict as error:
                raise HTTPException(status_code=409, detail="其他窗口已修改这条笔记。可将当前草稿保留为私密副本。") from error
            except InvalidData as error:
                raise HTTPException(status_code=422, detail=str(error)) from error

        return store_handler


class ExportSelection(BaseModel):
    id: str
    updated: int | None
    private: bool


def router(store: Store, document_title: Callable[[str], str] | None = None) -> APIRouter:
    api = APIRouter(route_class=_StoreRoute)

    @api.get("/state")
    def get_state():
        return store.snapshot()

    @api.get("/settings")
    def get_settings():
        return store.settings()

    @api.patch("/settings")
    def patch_settings(patch: dict):
        return store.set_settings(patch)

    @api.put("/progress/{doc:path}")
    def put_progress(doc: str, patch: dict):
        return store.set_progress(doc, patch)

    @api.put("/reviews/{doc:path}")
    def put_review(doc: str, patch: dict):
        return store.set_review(doc, patch)

    @api.post("/sessions")
    def post_session(session: dict):
        return store.record_session(session)

    @api.get("/statistics")
    def get_statistics():
        return store.statistics()

    @api.get("/notes")
    @api.get("/annotations")
    def get_notes():
        return store.notes()

    @api.put("/notes/{note_id:path}")
    @api.put("/annotations/{note_id:path}")
    def put_note(note_id: str, patch: dict):
        return store.set_note(note_id, patch)

    @api.delete("/notes/{note_id:path}")
    def delete_note(note_id: str):
        return store.delete_note(note_id)

    @api.put("/note-copies/{note_id:path}")
    def keep_conflicting_draft(note_id: str, draft: dict):
        return store.keep_conflicting_draft(note_id, draft)

    @api.get("/conversations")
    def get_conversations():
        return store.conversations()

    @api.put("/conversations/{conversation_id:path}")
    def put_conversation(conversation_id: str, data: dict):
        return store.set_conversation(conversation_id, data)

    @api.delete("/conversations/{conversation_id:path}")
    def delete_conversation(conversation_id: str):
        return store.delete_conversation(conversation_id)

    def markdown_download(notes: list[dict]):
        return Response(
            _markdown(notes, document_title), media_type="text/markdown",
            headers={"Content-Disposition": 'attachment; filename="zhimo-notes.md"'},
        )

    @api.get("/export/markdown")
    def export_markdown():
        return markdown_download(store.notes())

    @api.post("/export/markdown")
    def export_selection(selection: list[ExportSelection]):
        # Check all selected versions against a single SQLite snapshot. Never
        # replace a previewed public note with newer, possibly private content.
        indexed = {n["id"]: n for n in store.notes()}
        approved = {}
        for item in selection:
            note = indexed.get(item.id)
            if (not note or note.get("deleted") or note.get("updated") != item.updated
                    or bool(note.get("private")) != item.private):
                raise HTTPException(status_code=409, detail="所选笔记已变化，未导出。请刷新列表并重新核对筛选结果。")
            approved[item.id] = note
        return markdown_download(list(approved.values()))

    @api.get("/export/json")
    def export_json():
        return Response(
            json.dumps(store.export_data(), ensure_ascii=False, indent=2) + "\n",
            media_type="application/json",
            headers={"Content-Disposition": 'attachment; filename="zhimo-learning.json"'},
        )

    @api.get("/backups")
    def get_backups():
        return store.backups()

    @api.post("/backups")
    def post_backup():
        return store.create_backup()

    @api.post("/backups/import")
    def upload_backup(request: Request, data: bytes = Body(media_type="application/octet-stream")):
        content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if content_type != "application/octet-stream":
            raise HTTPException(status_code=415, detail="Use application/octet-stream for backup uploads")
        return store.import_backup(data)

    @api.get("/backups/{name}")
    def download_backup(name: str):
        return FileResponse(store.backup_file(name), filename=name, media_type="application/octet-stream")

    @api.get("/backups/{name}/preview")
    def preview_backup(name: str):
        return store.preview_backup(name)

    @api.post("/backups/{name}/restore")
    def restore_backup(name: str):
        return store.restore_backup(name)

    return api
