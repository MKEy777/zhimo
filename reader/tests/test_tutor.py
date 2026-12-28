import asyncio
import json
import sys
import threading
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from reader.backend import tutor, tutor_context


END = "data: [DONE]\n\n"
BOOK_TEXT = "制度构成约束，允许不同的回应。" + "长" * 110


def frame(text=None, *, finish=None, usage=None):
    choice = {"delta": {"content": text}, "finish_reason": finish}
    return "data: " + json.dumps({"choices": [choice], "usage": usage}, ensure_ascii=False) + "\n\n"


def sse_events(response):
    return [(event.splitlines()[0][7:], json.loads(event.splitlines()[1][6:]))
            for event in response.text.strip().split("\n\n") if event]


class MemoryStore:
    def __init__(self):
        self.preferences = {"theme": "paper"}
        self.notes = [
            dict(id="self-test", doc="work", kind="answer", title="制度", text="我认为制度排除了行动。", updated=1),
            dict(id="private", doc="work", kind="note", title="私密标题", text="私密笔记内容", private=True, updated=2),
            dict(id="deleted", doc="work", kind="note", text="已删除的笔记", deleted=True, updated=3),
            dict(id="unrelated", doc="other", kind="note", text="遥远的天空", updated=4),
        ]
        self.progress = {"work": {"percent": 42, "mastery": "基本理解", "pos": "内部位置"},
                         "other": {"percent": 19}}

    def settings(self):
        return dict(self.preferences)

    def set_settings(self, patch):
        self.preferences.update(patch)
        return self.settings()

    def snapshot(self):
        return {"settings": self.settings(), "notes": self.notes, "progress": self.progress, "reviews": {}}


@pytest.fixture
def upstream():
    calls = []
    replies = deque()

    class ModelServer(BaseHTTPRequestHandler):
        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, self.headers.get("Authorization"), payload))
            if not replies:
                self.send_error(503)
                return
            reply = replies.popleft()
            if callable(reply):
                reply(self)
                return
            status, content_type, body = reply
            body = body.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), ModelServer)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", calls, replies
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.fixture
def local_tutor(monkeypatch):
    credentials = {}
    store = MemoryStore()
    searched = []
    app = FastAPI()

    @app.middleware("http")
    async def fixture_middleware(request, call_next):
        response = await call_next(request)
        response.headers["X-Tutor-Fixture"] = "local"
        return response

    def search(query, limit=8):
        searched.append((query, limit, threading.current_thread().name))
        return [
            dict(doc="work", i=3, title="著作甲", kind="book", text=BOOK_TEXT, unit="第一节", line=23),
            dict(doc="book2", i=8, title="著作乙", kind="book", text="本次移除的资料。"),
            dict(doc="concept", i=2, title="制度概念卡", kind="concept", text="概念卡上的说明。"),
            dict(doc="work", i=3, title="重复的检索命中", kind="book", text=BOOK_TEXT),
        ]

    monkeypatch.setattr(tutor, "_read_key", lambda endpoint: credentials.get(endpoint, ""))
    monkeypatch.setattr(tutor, "_write_key", lambda endpoint, key: credentials.__setitem__(endpoint, key))
    app.include_router(tutor.router(store, search), prefix="/api")
    with TestClient(app) as client:
        yield client, store, searched, credentials, app


def configure(client, url, **extra):
    result = client.put("/api/tutor/settings", json={"base_url": url, "model": "fixture-model", **extra})
    assert result.status_code == 200, result.text
    return result.json()


def preview(client, **fields):
    response = client.post("/api/tutor/context", json={"doc": "work", "question": "这里如何理解制度？", **fields})
    assert response.status_code == 200, response.text
    return response.json()


def chat(client, context, *include):
    return client.post("/api/tutor/chat", json={"preview_id": context["preview_id"], "include": include})


def test_context_previews_only_relevant_public_material_without_model_call(local_tutor, upstream):
    client, _, searches, _, _ = local_tutor
    url, calls, _ = upstream
    configure(client, url, preferences="先介绍论证的条件。")
    context = preview(client, selection="选中的制度片段", history=[{"role": "assistant", "content": "上次的回答〔99〕"}])
    listing = json.dumps(context, ensure_ascii=False)
    assert context["target"] == {"base_url": url, "model": "fixture-model"}
    assert not calls
    assert searches[0][:2] == ("这里如何理解制度？ 选中的制度片段", 8)
    assert "worker thread" in searches[0][2]
    assert [item["ref"] for item in context["items"] if item["kind"] == "evidence"] == [1, 2, 3]
    assert context["items"][1]["text"] == BOOK_TEXT
    for expected in ("选中的制度片段", "自测作答", "已读 42%", "先介绍论证的条件。", "上次的回答"):
        assert expected in listing
    for excluded in ("私密标题", "私密笔记内容", "已删除的笔记", "遥远的天空", "内部位置", "19%", "〔99〕"):
        assert excluded not in listing


def test_stream_uses_only_retained_items_and_validates_verbatim_citations(local_tutor, upstream):
    client, _, _, _, _ = local_tutor
    url, calls, replies = upstream
    configure(client, url, api_key="fake-local-key", depth="deep", preferences="移除的偏好。")
    context = preview(client, selection="移除的选中文字", history=[{"role": "user", "content": "移除的历史问题"}])
    text = (frame("## 书中证据\n依据[1]说明，短引[[1|制度")
            + frame("构成约束]]。丢弃[2]与[99]。[[1|不存在的句子]]。[[3|概念卡上的说明。]]")
            + frame("[[1|" + "长" * 101 + "]]，再转述[3]。")
            + frame(finish="stop", usage={"prompt_tokens": 42, "completion_tokens": 16, "total_tokens": 58}) + END)
    replies.append((200, "text/event-stream", text))
    response = chat(client, context, "evidence-1", "evidence-3")
    assert response.status_code == 200
    assert response.headers["Content-Type"].startswith("text/event-stream")
    assert response.headers["Cache-Control"] == "no-cache, no-store"
    events = sse_events(response)
    citations = {data["ref"]: data for event, data in events if event == "citation"}
    assert citations[1] == {"ref": 1, "doc": "work", "i": 3, "title": "著作甲", "source_kind": "book",
                            "unit": "第一节", "line": 23, "quote": "制度构成约束"}
    assert set(citations) == {1, 3}
    assert "quote" not in citations[3]
    answer = "".join(data["text"] for event, data in events if event == "delta")
    assert "〔1〕" in answer and "〔3〕" in answer
    for withheld in ("[2]", "[99]", "不存在的句子", "概念卡上的说明。", "长" * 101):
        assert withheld not in answer
    assert ("usage", {"prompt_tokens": 42, "completion_tokens": 16, "total_tokens": 58}) in events
    assert events[-1] == ("done", {"truncated": False})

    path, authorization, received = calls[0]
    assert path == "/v1/chat/completions"
    assert authorization == "Bearer fake-local-key"
    assert received["stream_options"] == {"include_usage": True}
    assert "论证环节" in received["messages"][0]["content"]
    material = json.loads(received["messages"][1]["content"])
    assert material["问题"] == "这里如何理解制度？"
    assert [item["编号"] for item in material["资料"]] == [1, 3]
    forwarded = received["messages"][1]["content"]
    for withheld in ("本次移除的资料", "移除的偏好", "移除的选中文字", "移除的历史问题", "我认为", "已读 42%"):
        assert withheld not in forwarded


@pytest.mark.parametrize("change", [{"private": True}, {"deleted": True}, {"text": "已更新"}])
def test_invalidated_note_requires_new_preview(local_tutor, upstream, change):
    client, store, _, _, _ = local_tutor
    url, calls, _ = upstream
    configure(client, url)
    context = preview(client)
    note = next(item for item in context["items"] if item["kind"] == "note")
    store.notes[0].update(change)
    assert chat(client, context, note["id"]).status_code == 409
    assert not calls


def test_unapproved_or_expired_preview_cannot_be_sent(local_tutor, upstream, monkeypatch):
    client, _, _, _, _ = local_tutor
    url, calls, _ = upstream
    configure(client, url)
    context = preview(client)
    assert chat(client, context, "invented").status_code == 422
    monkeypatch.setattr(tutor_context, "PREVIEW_SECONDS", 0)
    assert chat(client, context, "evidence-1").status_code == 409
    assert not calls


def test_changed_settings_cannot_send_previously_approved_material(local_tutor, upstream):
    client, _, _, _, _ = local_tutor
    url, calls, _ = upstream
    configure(client, url)
    context = preview(client)
    configure(client, url, depth="deep")
    assert chat(client, context, "evidence-1").status_code == 409
    assert not calls


def test_settings_key_is_separate_and_test_has_no_library_material(local_tutor, upstream):
    client, store, searches, keys, _ = local_tutor
    url, calls, replies = upstream
    saved = configure(client, url, api_key="fake-saved-key", preferences="阅读偏好。")
    assert saved["has_key"]
    assert "api_key" not in store.settings()["tutor"]
    assert "fake-saved-key" not in client.get("/api/tutor/settings").text
    assert keys == {url + "/chat/completions": "fake-saved-key"}
    reply = (200, "application/json", '{"choices":[{"message":{"role":"assistant","content":"好"}}]}')
    replies.extend([reply, reply])
    assert client.post("/api/tutor/test", json={}).json() == {"ok": True}
    different_url = url.replace("127.0.0.1", "localhost")
    assert client.post("/api/tutor/test", json={"base_url": different_url}).status_code == 200
    assert calls[0][1] == "Bearer fake-saved-key"
    assert calls[1][1] is None
    assert all("阅读偏好" not in str(payload) for _, _, payload in calls)
    assert not searches
    assert not configure(client, url, remove_key=True)["has_key"]
    assert store.settings()["theme"] == "paper"


@pytest.mark.parametrize("address", ["http://example.invalid/v1", "https://user:fake@example.invalid/v1",
                                     "http://127.0.0.1:0/v1", "https://example.invalid/v1?token=fake"])
def test_invalid_addresses_avoid_credential_resolution(local_tutor, address):
    client, store, _, keys, _ = local_tutor
    reply = client.put("/api/tutor/settings", json={"base_url": address, "api_key": "fake-local-key"})
    assert reply.status_code == 422
    assert "fake" not in reply.text
    assert not keys and "tutor" not in store.settings()


def test_accepts_https_and_full_chat_completions_urls_without_connecting(local_tutor):
    client, _, _, keys, _ = local_tutor
    url = "https://example.invalid/gateway/chat/completions"
    assert configure(client, url, api_key="fake-remote-key")["base_url"] == url
    assert keys == {url: "fake-remote-key"}


def test_windows_credential_calls_use_a_separate_endpoint_target(monkeypatch):
    entries = {}

    class WinError(Exception):
        winerror = 1168

    def read(target, kind, flags):
        assert kind == 1 and flags == 0
        if target not in entries:
            raise WinError
        return entries[target]

    def write(entry, flags):
        assert flags == 0 and entry["Type"] == 1 and entry["Persist"] == 2
        assert isinstance(entry["CredentialBlob"], str)
        entries[entry["TargetName"]] = {**entry, "CredentialBlob": entry["CredentialBlob"].encode("utf-16-le")}

    def delete(target, kind, flags):
        read(target, kind, flags)
        del entries[target]

    monkeypatch.setitem(sys.modules, "pywintypes", SimpleNamespace(error=WinError))
    monkeypatch.setitem(sys.modules, "win32cred", SimpleNamespace(
        CRED_TYPE_GENERIC=1, CRED_PERSIST_LOCAL_MACHINE=2, CredRead=read, CredWrite=write, CredDelete=delete,
    ))
    endpoint = "http://127.0.0.1:9977/v1/chat/completions"
    tutor._write_key(endpoint, "fake-adapter-key")
    assert list(entries)[0].startswith("Zhimo.Reader.Tutor:")
    assert tutor._read_key(endpoint) == "fake-adapter-key"
    assert tutor._read_key(endpoint.replace("9977", "9978")) == ""
    tutor._write_key(endpoint, "")
    tutor._write_key(endpoint, "")
    assert tutor._read_key(endpoint) == ""


def test_falls_back_for_provider_without_stream_usage_and_accepts_empty_material(local_tutor, upstream):
    client, _, _, _, _ = local_tutor
    url, calls, replies = upstream
    configure(client, url)
    context = preview(client)
    replies.extend([(400, "application/json", '{"error":"unsupported stream_options"}'),
                    (200, "text/event-stream", frame("## 未决\n目前没有资料。") + frame(finish="length") + END)])
    events = sse_events(chat(client, context))
    assert len(calls) == 2
    assert "stream_options" in calls[0][2] and "stream_options" not in calls[1][2]
    assert json.loads(calls[1][2]["messages"][1]["content"])["资料"] == []
    assert all(event != "usage" for event, _ in events)
    assert events[-1] == ("done", {"truncated": True})


def test_provider_error_does_not_expose_body_and_same_plan_can_retry(local_tutor, upstream):
    client, _, _, _, _ = local_tutor
    url, calls, replies = upstream
    configure(client, url)
    context = preview(client)
    replies.extend([(401, "application/json", '{"error":"possibly echoes a key or reading material"}'),
                    (200, "text/event-stream", frame("重试答复") + END)])
    failure = sse_events(chat(client, context, "evidence-1"))
    assert len(failure) == 1 and failure[0][0] == "error"
    assert "echoes" not in failure[0][1]["message"]
    events = sse_events(chat(client, context, "evidence-1"))
    assert events[-1][0] == "done"
    assert calls[0][2] == calls[1][2]


def test_incomplete_response_preserves_partial_text_and_reports_error(local_tutor, upstream):
    client, _, _, _, _ = local_tutor
    url, _, replies = upstream
    configure(client, url)
    context = preview(client)
    replies.append((200, "text/event-stream", frame("已经收到的部分。")))
    events = sse_events(chat(client, context))
    assert events[0] == ("delta", {"text": "已经收到的部分。"})
    assert events[-1][0] == "error"


def test_client_disconnect_closes_the_upstream_stream(local_tutor, upstream):
    client, _, _, _, app = local_tutor
    url, _, replies = upstream
    configure(client, url)
    context = preview(client)
    closed = threading.Event()

    def open_reply(handler):
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        handler.wfile.write(frame("首段").encode("utf-8"))
        handler.wfile.flush()
        handler.connection.settimeout(4)
        try:
            if handler.connection.recv(1) == b"":
                closed.set()
        except ConnectionResetError:
            closed.set()

    replies.append(open_reply)

    async def exchange():
        incoming = asyncio.Queue()
        request = json.dumps({"preview_id": context["preview_id"], "include": []}).encode("utf-8")
        await incoming.put({"type": "http.request", "body": request})
        body = []

        async def send(message):
            chunk = message.get("body", b"")
            if chunk:
                body.append(chunk)
                await incoming.put({"type": "http.disconnect"})

        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
                 "method": "POST", "scheme": "http", "path": "/api/tutor/chat", "query_string": b"",
                 "headers": [(b"content-type", b"application/json")], "server": ("127.0.0.1", 80)}
        await asyncio.wait_for(app(scope, incoming.get, send), timeout=2)
        assert "首段" in b"".join(body).decode("utf-8")

    asyncio.run(exchange())
    assert closed.wait(2)

def test_disallow_learning_omits_all_notes_and_progress_even_for_current_doc(local_tutor, upstream):
    client, _, _, _, _ = local_tutor
    url, calls, replies = upstream
    configure(client, url, allow_learning=False)
    context = preview(client, selection="本次选择的课文")
    assert {item["kind"] for item in context["items"]} == {"evidence", "selection"}
    replies.append((200, "text/event-stream", frame("这是我的解释。") + END))
    response = chat(client, context, *(item["id"] for item in context["items"]))
    assert sse_events(response)[-1][0] == "done"
    prompt = calls[0][2]["messages"][1]["content"]
    assert "本次选择的课文" in prompt
    assert all(s not in prompt for s in ["基本理解","我认为","私密标题","42%"])


def test_split_reasoning_and_wrapped_answers_are_checked_before_display(local_tutor, upstream):
    client, _, _, _, _ = local_tutor
    url, _, replies = upstream
    configure(client, url)
    context = preview(client)
    response_text = ('<think>内部说明不应显示</think>\n' + chr(96)*3 + 'json\n' +
                     json.dumps({'资料':'无需重复','问题':'无需复述',
                                 '回答':'这段说明[[1|制度构成约束]]，[[1|不匹配]]。'}) + '\n' + chr(96)*3)
    replies.append((200, "text/event-stream", "".join(frame(c) for c in response_text) + END))
    events = sse_events(chat(client, context, "evidence-1"))
    assert [e for e in events if e[0]=="citation"][0][1]["quote"] == "制度构成约束"
    assert "".join(data["text"] for event, data in events if event=="delta") == "这段说明〔1〕，（引文待核对）。"
    assert events[-1][0] == "done"


@pytest.mark.parametrize("invalid", [
    '{"资料":"隐藏资料","问题":"原问题"}',
    '{"资料":"隐藏资料","问题":"未完成',
    "<think>只生成了草稿",
])
def test_incomplete_or_echoed_replies_never_become_answers(local_tutor, upstream, invalid):
    client, _, _, _, _ = local_tutor
    url, _, replies = upstream
    configure(client, url)
    context = preview(client)
    replies.append((200, "text/event-stream", frame(invalid) + END))
    events = sse_events(chat(client, context, "evidence-1"))
    assert [event for event, _ in events] == ["error"]
    assert "隐藏资料" not in str(events)


def test_reply_stream_emits_prose_immediately_and_handles_escaped_surrogates():
    from reader.backend.tutor_stream import ReplyContent

    reply = ReplyContent()
    assert reply.push("普通回答") == "普通回答"
    assert reply.push("的第二句。") == "的第二句。"
    assert reply.push("", final=True) == ""
    reply = ReplyContent()
    assert reply.push('{"answer":"第一句\\ud800"}', final=True) == "第一句�"
