import sqlite3
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from contextlib import closing
from datetime import date, timedelta
from threading import Barrier, Event
from urllib.parse import quote

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from reader.backend import store as storage
from reader.backend.store import MissingData, Store, router


def client_for(store):
    app = FastAPI()
    app.include_router(router(store), prefix="/api")
    return TestClient(app)


@pytest.fixture
def api(tmp_path):
    store = Store(tmp_path)
    with client_for(store) as client:
        yield store, client


def test_learning_state_merges_patches_and_persists(api, monkeypatch):
    store, client = api
    assert client.get("/api/state").json() == {
        "settings": {}, "progress": {}, "notes": [], "sessions": [], "reviews": {},
    }

    assert client.patch("/api/settings", json={
        "lastDoc": "卷一", "theme": {"mode": "light", "font": "serif"},
    }).status_code == 200
    settings = {"lastDoc": "卷一", "theme": {"mode": "dark"}}
    assert client.patch("/api/settings", json={"theme": settings["theme"]}).json() == settings
    assert client.get("/api/settings").json() == settings

    doc = "卷一/绪论"
    doc_url = quote(doc, safe="")
    progress = client.put(f"/api/progress/{doc_url}", json={
        "doc": "ignored", "pos": {"i": 3, "offset": 2, "hash": "abc", "anchor": "节一"},
        "percent": 21.5, "updated": 1_800_000_000_000, "done": False, "custom": {"version": 1},
    }).json()
    assert progress["doc"] == doc
    assert progress["updated"] == 1_800_000_000_000
    assert client.put(f"/api/progress/{doc_url}", json={"percent": 101}).status_code == 422
    now = 1_800_000_000_100
    monkeypatch.setattr(storage, "_now_ms", lambda: now)
    expected = {
        **progress, "mastery": "熟悉", "reread": True, "updated": now, "pos": {**progress["pos"], "offset": 4},
    }
    assert client.put(f"/api/progress/{doc_url}", json={
        "mastery": "熟悉", "pos": {"offset": 4}, "reread": True,
    }).json() == expected
    assert client.put("/api/progress/other", json={}).json()["updated"] == now

    review = {"doc": doc, "enabled": True, "stage": 1, "due": 1_800_000_000_000, "schedule": "custom"}
    assert client.put(f"/api/reviews/{doc_url}", json=review).json() == review
    assert client.put(f"/api/reviews/{doc_url}", json={"stage": 2}).json() == {**review, "stage": 2}

    reopened = Store(store.folder)
    assert reopened.settings() == settings
    assert reopened.snapshot() == client.get("/api/state").json()
    assert reopened.snapshot()["progress"][doc] == expected


def test_session_uses_cumulative_max_and_groups_exactly_once(api):
    store, client = api
    first = {"id": "a", "doc": "chapter", "date": "2026-12-27", "seconds": 10, "chars": 75, "source": "reader"}
    assert client.post("/api/sessions", json=first).json() == first
    half = {key: value for key, value in first.items() if key != "source"}
    assert client.post("/api/sessions", json={**half, "seconds": 8, "chars": 90}).json() == {
        **first, "chars": 90,
    }
    assert client.post("/api/sessions", json={**half, "seconds": 12.5, "chars": 80}).json() == {
        **first, "seconds": 12.5, "chars": 90,
    }
    assert client.post("/api/sessions", json={**half, "seconds": -1}).status_code == 422
    assert client.post("/api/sessions", json={**half, "date": "20261227"}).status_code == 422

    client.post("/api/sessions", json={**half, "id": "b", "seconds": 7, "chars": 20}).raise_for_status()
    client.post("/api/sessions", json={
        **half, "id": "c", "date": "2026-12-28", "seconds": 6, "chars": 50,
    }).raise_for_status()
    assert len(store.snapshot()["sessions"]) == 3
    assert client.get("/api/statistics").json() == {
        "days": [
            {"date": "2026-12-27", "seconds": 19.5, "chars": 110, "sessions": 2},
            {"date": "2026-12-28", "seconds": 6, "chars": 50, "sessions": 1},
        ],
        "total": {"seconds": 25.5, "chars": 160, "sessions": 3},
    }


def test_note_alias_soft_delete_exports_and_conversation_replacement(api, monkeypatch):
    store, client = api
    now = 1_800_000_000_000
    monkeypatch.setattr(storage, "_now_ms", lambda: now)
    original = client.put("/api/annotations/exercise", json={
        "id": "ignored", "doc": "chapter", "kind": "essay", "title": "写作练习", "text": "我的文章",
        "quote": "原文\n下一行", "loc": {"i": 5}, "tags": ["复习"], "private": True,
        "created": 1, "updated": 1, "extra": {"graded": False},
    }).json()
    assert original["id"] == "exercise"
    assert original["created"] == original["updated"] == now
    now += 100
    assert client.put("/api/notes/exercise", json={"text": "修订稿"}).json() == {
        **original, "text": "修订稿", "updated": now,
    }
    client.put("/api/notes/answer", json={"doc": "chapter", "kind": "answer", "text": "待删除的回答"}).raise_for_status()
    assert client.delete("/api/notes/answer").json()["deleted"] is True
    assert client.delete("/api/notes/unknown").status_code == 404
    assert client.get("/api/notes").json() == client.get("/api/annotations").json()
    assert any(note["deleted"] for note in client.get("/api/notes").json())

    first = {"id": "mentor", "title": "讨论", "doc": "chapter", "messages": [{"role": "user", "x": 1}], "extra": 1}
    second = {"id": "mentor", "title": "第二轮", "doc": "chapter", "messages": [{"role": "assistant"}]}
    assert client.put("/api/conversations/mentor", json=first).json() == first
    assert client.put("/api/conversations/mentor", json=second).json() == second
    assert store.conversations() == [second]

    markdown = client.get("/api/export/markdown")
    assert "attachment" in markdown.headers["content-disposition"]
    assert "text/markdown" in markdown.headers["content-type"]
    assert "修订稿" in markdown.content.decode("utf-8")
    assert "> 原文\n> 下一行" in markdown.text
    assert "待删除的回答" not in markdown.text
    export = client.get("/api/export/json")
    assert "attachment" in export.headers["content-disposition"]
    assert export.json() == {**store.snapshot(), "conversations": [second]}

    assert client.put("/api/annotations/answer", json={"deleted": False}).json()["text"] == "待删除的回答"
    assert "待删除的回答" in client.get("/api/export/markdown").text
    assert client.delete("/api/conversations/mentor").json() == {"id": "mentor", "deleted": True}
    assert client.get("/api/conversations").json() == []


def test_rejects_api_key_fields_and_rolls_back_the_patch(api):
    store, client = api
    preferences = {"theme": "light", "apiKeyConfigured": True}
    client.patch("/api/settings", json=preferences).raise_for_status()
    response = client.patch("/api/settings", json={
        "theme": "dark", "mentor": {"provider_api_key": "example-only"},
    })
    assert response.status_code == 422
    assert "example-only" not in response.text
    assert store.settings() == preferences
    assert client.put("/api/conversations/c", json={"apiKey": "example-only"}).status_code == 422
    assert store.conversations() == []


def test_concurrent_updates_to_the_same_records_are_preserved(tmp_path):
    stores = [Store(tmp_path), Store(tmp_path)]
    ready = Barrier(12)
    for store in stores:
        store.set_settings({"lastDoc": "chapter"})
    stores[0].set_progress("chapter", {"done": True})
    fields = {f"field_{i}": i for i in range(12)}

    def update(item):
        field, index = item
        store = stores[index % len(stores)]
        ready.wait(timeout=10)
        store.set_settings({field: index})
        store.set_progress("chapter", {field: index})
        store.set_review("chapter", {field: index})
        store.set_note("n", {field: index})
        store.record_session({
            "id": "session", "doc": "chapter", "date": "2026-12-28", "seconds": index, "chars": 55 - index,
            field: index,
        })

    with ThreadPoolExecutor(max_workers=len(fields)) as executor:
        list(executor.map(update, fields.items()))
    state = stores[0].snapshot()
    assert state["settings"] == {"lastDoc": "chapter", **fields}
    assert state["progress"]["chapter"]["done"] is True
    assert len(state["sessions"]) == 1
    assert state["sessions"][0]["seconds"] == 11
    assert state["sessions"][0]["chars"] == 55
    for record in (state["progress"]["chapter"], state["reviews"]["chapter"], state["notes"][0], state["sessions"][0]):
        assert {name: record[name] for name in fields} == fields


def test_download_import_preview_restore_and_recover_previous_state(api):
    store, client = api
    store.set_settings({"theme": "saved"})
    store.set_progress("d", {"percent": 25})
    store.set_review("d", {"stage": 3})
    store.set_note("n", {"doc": "d", "text": "原始笔记"})
    store.record_session({"id": "s", "doc": "d", "date": "2026-12-28", "seconds": 4, "chars": 12})
    store.set_conversation("c", {"doc": "d", "messages": [{"role": "assistant", "content": "原始对话"}]})
    saved = store.export_data()

    backup = client.post("/api/backups").json()
    assert set(backup) == {"name", "size", "created"}
    assert backup in client.get("/api/backups").json()
    download = client.get(f"/api/backups/{backup['name']}")
    assert download.status_code == 200
    assert "attachment" in download.headers["content-disposition"]
    assert download.content.startswith(b"SQLite format 3\x00")
    assert len(download.content) == backup["size"]
    reimported = client.post("/api/backups/import", content=download.content, headers={
        "content-type": "application/octet-stream",
    }).json()
    assert reimported in client.get("/api/backups").json()
    name = reimported["name"]
    assert name != backup["name"]
    assert client.get(f"/api/backups/{name}/preview").json() == {"notes": 1, "progress": 1, "conversations": 1}

    store.set_settings({"theme": "current", "extra": True})
    store.set_progress("d", {"percent": 70})
    store.set_review("d", {"stage": 5})
    store.delete_note("n")
    store.delete_conversation("c")
    store.record_session({"id": "s", "doc": "d", "date": "2026-12-28", "seconds": 9, "chars": 12})
    current = store.export_data()
    assert client.get(f"/api/backups/{name}/preview").json() == {"notes": 1, "progress": 1, "conversations": 1}
    assert store.export_data() == current

    result = client.post(f"/api/backups/{name}/restore").json()
    assert result["restored"] == name
    assert store.export_data() == saved
    pre_restore = result["backup"]["name"]
    assert pre_restore.startswith("pre-restore-")
    assert client.get(f"/api/backups/{pre_restore}/preview").json()["conversations"] == 0
    client.post(f"/api/backups/{pre_restore}/restore").raise_for_status()
    assert Store(store.folder).export_data() == current


def test_invalid_backup_cannot_be_imported_or_restored_and_paths_are_restricted(api):
    store, client = api
    store.set_settings({"theme": "current"})
    backup = store.create_backup()
    live_state = store.export_data()
    before = store.backups()
    assert client.post("/api/backups/import", content=b"broken", headers={
        "content-type": "application/octet-stream",
    }).status_code == 422
    assert client.post("/api/backups/import", content=b"broken", headers={
        "content-type": "text/plain",
    }).status_code == 415
    download = store.backup_file(backup["name"]).read_bytes()
    for invalid in (download[:-100], download + b"extra"):
        assert client.post("/api/backups/import", content=invalid, headers={
            "content-type": "application/octet-stream",
        }).status_code == 422
    assert store.backups() == before

    for unsafe in ("reader.sqlite3", "../reader.sqlite3", "..\\reader.sqlite3", str(store.database), backup["name"] + ":$DATA"):
        with pytest.raises(MissingData):
            store.backup_file(unsafe)
        assert client.get(f"/api/backups/{quote(unsafe, safe='')}").status_code == 404

    target = store.backup_file(backup["name"])
    target.write_bytes(b"corrupt")
    before_failed_restore = store.backups()
    assert client.get(f"/api/backups/{backup['name']}/preview").status_code == 422
    assert client.post(f"/api/backups/{backup['name']}/restore").status_code == 422
    assert store.export_data() == live_state
    assert store.backups() == before_failed_restore


def test_backup_names_cannot_expose_hardlinked_files(api):
    store, client = api
    name = "manual-20261228T000000Z-000000000000.sqlite3"
    path = store.backup_dir / name
    try:
        path.hardlink_to(store.database)
    except OSError:
        pytest.skip("The temporary directory filesystem does not support hard links")
    assert all(backup["name"] != name for backup in store.backups())
    assert client.get(f"/api/backups/{name}").status_code == 404
    assert client.get(f"/api/backups/{name}/preview").status_code == 404
    assert client.post(f"/api/backups/{name}/restore").status_code == 404


def test_daily_startup_backups_keep_first_snapshot_and_last_fourteen_days(tmp_path, monkeypatch):
    first = date(2026, 12, 1)
    day = first
    monkeypatch.setattr(storage, "_today", lambda: day)
    store = Store(tmp_path)
    store.set_progress("d", {"percent": 22})
    first_name = f"daily-{first.isoformat()}.sqlite3"
    startup = Store(tmp_path)
    assert [backup["name"] for backup in startup.backups()] == [first_name]
    assert startup.preview_backup(first_name)["progress"] == 0
    manual = startup.create_backup()["name"]

    for offset in range(1, 16):
        day = first + timedelta(days=offset)
        startup = Store(tmp_path)
    names = {backup["name"] for backup in startup.backups()}
    assert names == {manual} | {
        f"daily-{(first + timedelta(days=offset)).isoformat()}.sqlite3" for offset in range(2, 16)
    }


def test_upgrade_backups_old_schema_and_restore_migrates_it(tmp_path):
    original = Store(tmp_path)
    original.set_note("n", {"doc": "chapter", "text": "旧笔记"})
    original.set_progress("chapter", {"percent": 40})
    with closing(sqlite3.connect(original.database)) as db, db:
        db.execute("DROP TABLE conversations")
        db.execute("PRAGMA user_version = 1")

    upgraded = Store(tmp_path)
    with closing(sqlite3.connect(upgraded.database)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (2,)
    upgrade_backup, = [backup for backup in upgraded.backups() if backup["name"].startswith("pre-upgrade-")]
    path = upgraded.backup_file(upgrade_backup["name"])
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (1,)
    assert upgraded.preview_backup(path.name) == {"notes": 1, "progress": 1, "conversations": 0}

    upgraded.set_progress("chapter", {"percent": 75})
    upgraded.set_conversation("c", {"messages": [{"content": "new"}]})
    upgraded.restore_backup(path.name)
    assert upgraded.notes()[0]["text"] == "旧笔记"
    assert upgraded.snapshot()["progress"]["chapter"]["percent"] == 40
    assert upgraded.conversations() == []
    with closing(sqlite3.connect(upgraded.database)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (2,)


def test_writer_and_restore_are_serialized_across_store_instances(tmp_path, monkeypatch):
    store = Store(tmp_path)
    writer = Store(tmp_path)
    store.set_progress("d", {"percent": 20})
    backup = store.create_backup()["name"]
    store.set_progress("d", {"percent": 40})
    restoring = Event()
    writing = Event()
    continue_restore = Event()
    restore = store._restore_from

    def pause_before_restore(source):
        restoring.set()
        assert continue_restore.wait(timeout=10)
        return restore(source)

    def patch_progress():
        writing.set()
        return writer.set_progress("d", {"reread": True})

    monkeypatch.setattr(store, "_restore_from", pause_before_restore)
    with ThreadPoolExecutor(max_workers=2) as executor:
        restore_task = executor.submit(store.restore_backup, backup)
        try:
            assert restoring.wait(timeout=10)
            write_task = executor.submit(patch_progress)
            assert writing.wait(timeout=10)
            with pytest.raises(TimeoutError):
                write_task.result(timeout=0.15)
        finally:
            continue_restore.set()
        result = restore_task.result(timeout=10)
        assert write_task.result(timeout=10)["percent"] == 20
    assert store.snapshot()["progress"]["d"]["reread"] is True
    with closing(sqlite3.connect(store.backup_file(result["backup"]["name"]))) as db:
        assert db.execute("SELECT json_extract(data, '$.percent') FROM progress").fetchone() == (40,)

def test_daily_backups_count_visits_and_cover_an_open_server(tmp_path, monkeypatch):
    first = date(2026, 1, 1)
    day = first
    monkeypatch.setattr(storage, "_today", lambda: day)
    store = Store(tmp_path)
    store.set_progress("d", {"percent": 11})
    manual = store.create_backup()["name"]
    for n in range(1, 16):
        day = first + timedelta(days=7*n)
        store.set_note("n", {"doc": "d", "text": f"week {n}"})
        name = f"daily-{day.isoformat()}.sqlite3"
        assert store.preview_backup(name)["progress"] == 1
        assert store.preview_backup(name)["notes"] == int(n > 1)
    assert {b["name"] for b in store.backups()} == {manual} | {
        f"daily-{(first + timedelta(days=n*7)).isoformat()}.sqlite3" for n in range(2, 16)
    }
