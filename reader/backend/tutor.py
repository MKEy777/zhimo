"""Personal tutor routes for the local Zhimo reader."""
from __future__ import annotations

import hashlib
import ipaddress
from dataclasses import dataclass
from threading import Lock
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from fastapi import APIRouter, Body, HTTPException, Request
from pydantic import BaseModel, Field, SecretStr, ValidationError
from starlette.concurrency import run_in_threadpool
from .retrieval import cancellable

from .tutor_context import (
    PREVIEW_SECONDS,
    SEARCH_LIMIT,
    ChatInput,
    ContextInput,
    Material,
    PreviewCache,
    evidence_materials,
    history_materials,
    learning_materials,
    notes_still_public,
)
from .tutor_stream import DEPTH_RULES, TutorProblem, TutorStream, model_messages, stream_answer, test_connection


@dataclass(frozen=True)
class Settings:
    base_url: str = ""
    model: str = ""
    depth: str = "standard"
    preferences: str = ""
    allow_learning: bool = True

    def preview_stamp(self) -> tuple:
        return self.base_url, self.model, self.depth, self.preferences, self.allow_learning

    def data(self) -> dict:
        return dict(base_url=self.base_url, model=self.model, depth=self.depth, preferences=self.preferences,
                    allow_learning=self.allow_learning)


class SettingsPatch(BaseModel):
    base_url: str | None = Field(default=None, max_length=550)
    model: str | None = Field(default=None, max_length=200)
    depth: str | None = None
    preferences: str | None = Field(default=None, max_length=1200)
    allow_learning: bool | None = None
    api_key: SecretStr | None = None
    remove_key: bool = False


def _loopback(hostname: str) -> bool:
    if hostname == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def _endpoint(base_url: str) -> str:
    if not base_url:
        return ""
    message = "请填写有效的本机 HTTP 或 HTTPS 接口地址。"
    if any(char.isspace() or ord(char) < 32 for char in base_url) or any(char in base_url for char in "\\?#"):
        raise TutorProblem(message, 422)
    try:
        parsed = urlsplit(base_url)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        raise TutorProblem(message, 422) from None
    if not hostname or "@" in parsed.netloc or parsed.scheme not in {"http", "https"} or port == 0:
        raise TutorProblem(message, 422)
    if parsed.scheme == "http" and not _loopback(hostname):
        raise TutorProblem("远程服务需要 HTTPS。本机 HTTP 请使用 localhost、127.0.0.1 或 [::1]。", 422)
    path = parsed.path.rstrip("/") or "/v1"
    if not path.endswith("/chat/completions"):
        path += "/chat/completions"
    try:
        return str(httpx.URL(urlunsplit((parsed.scheme, parsed.netloc, path, "", ""))))
    except httpx.InvalidURL:
        raise TutorProblem(message, 422) from None


def _target(endpoint: str) -> str:
    return "Zhimo.Reader.Tutor:" + hashlib.sha256(endpoint.encode("utf-8")).hexdigest()


def _read_key(endpoint: str) -> str:
    if not endpoint:
        return ""
    try:
        import win32cred
        from pywintypes import error as WindowsError
    except ImportError:
        raise TutorProblem("当前环境无法访问 Windows 凭据管理器。", 503) from None
    try:
        entry = win32cred.CredRead(_target(endpoint), win32cred.CRED_TYPE_GENERIC, 0)
        blob = entry["CredentialBlob"]
        if isinstance(blob, bytes):
            # CredWrite accepts a Unicode string. CredRead returns its UTF-16
            # bytes on Windows. Also accept keys saved as plain UTF-8 earlier.
            return blob.decode("utf-16-le" if b"\x00" in blob else "utf-8").rstrip("\x00")
        if isinstance(blob, str):
            return blob
        raise TutorProblem("导师的 Windows 凭据格式无效，请重新保存密钥。", 503)
    except WindowsError as exc:
        if exc.winerror == 1168:
            return ""
        raise TutorProblem("无法读取导师的 Windows 凭据。", 503) from None
    except (UnicodeError, KeyError):
        raise TutorProblem("导师的 Windows 凭据格式无效，请重新保存密钥。", 503) from None


def _write_key(endpoint: str, key: str) -> None:
    try:
        import win32cred
        from pywintypes import error as WindowsError
    except ImportError:
        raise TutorProblem("当前环境无法访问 Windows 凭据管理器。", 503) from None
    try:
        if key:
            win32cred.CredWrite({"Type": win32cred.CRED_TYPE_GENERIC, "TargetName": _target(endpoint),
                                "CredentialBlob": key, "Persist": win32cred.CRED_PERSIST_LOCAL_MACHINE,
                                "UserName": "Zhimo Reader Tutor"}, 0)
        else:
            win32cred.CredDelete(_target(endpoint), win32cred.CRED_TYPE_GENERIC, 0)
    except WindowsError as exc:
        if not key and exc.winerror == 1168:
            return
        raise TutorProblem("无法更新导师的 Windows 凭据。", 503) from None


def _settings(store) -> Settings:
    saved = store.settings().get("tutor")
    if not isinstance(saved, dict):
        return Settings()
    defaults = Settings().data()
    values = {name: saved[name] for name, default in defaults.items()
              if isinstance(saved.get(name), type(default))}
    defaults.update(values)
    if defaults["depth"] not in DEPTH_RULES:
        defaults["depth"] = "standard"
    return Settings(**defaults)


def _updated_settings(current: Settings, data: Any) -> tuple[Settings, SettingsPatch, str]:
    try:
        patch = SettingsPatch.model_validate(data)
    except ValidationError:
        raise TutorProblem("导师设置的格式无效或内容过长。", 422) from None
    values = current.data()
    for name in values:
        value = getattr(patch, name)
        if value is not None:
            values[name] = value.strip() if isinstance(value, str) else value
    if values["depth"] not in DEPTH_RULES:
        raise TutorProblem("请选择有效的回答深度。", 422)
    settings = Settings(**values)
    endpoint = _endpoint(settings.base_url)
    key = patch.api_key.get_secret_value().strip() if patch.api_key else ""
    if key and (len(key) > 1024 or any(not "!" <= char <= "~" for char in key)):
        raise TutorProblem("API 密钥格式无效。", 422)
    if key and patch.remove_key:
        raise TutorProblem("输入新密钥和移除密钥只能选择一项。", 422)
    if (patch.remove_key or key) and not endpoint:
        raise TutorProblem("请先填写接口地址，再更新 API 密钥。", 422)
    return settings, patch, key


def _ready(settings: Settings) -> str:
    endpoint = _endpoint(settings.base_url)
    if not endpoint or not settings.model:
        raise TutorProblem("请先在导师设置填写接口地址和模型名称。", 409)
    return endpoint


def _context_materials(store, search, data: ContextInput, settings: Settings) -> tuple[Material, ...]:
    question = data.question.strip()
    selection = data.selection.strip()
    query = f"{question[:400]} {selection[:280]}".strip()
    evidence = evidence_materials(search(query, limit=SEARCH_LIMIT))
    if not evidence and selection:
        evidence = evidence_materials(search(selection.splitlines()[0][:140], limit=SEARCH_LIMIT))
    title = "词条辨析与举例" if data.doc.startswith("t") and any(e.doc == data.doc and e.source_kind == "term" for e in evidence) else "选中的文字"
    items = [Material("selection", "selection", title, selection)] if selection else []
    if data.passage.strip() and data.passage.strip() != selection:
        items.append(Material("passage", "selection", "查词所在段落", data.passage.strip()))
    items.extend(evidence)
    if settings.allow_learning:
        items.extend(learning_materials(store.snapshot(), data, evidence))
    items.extend(history_materials(data.history))
    if settings.preferences:
        items.append(Material("preference", "preference", "导师偏好", settings.preferences))
    return tuple(items)


def router(store, search, *, watch_disconnect: bool = False) -> APIRouter:
    routes = APIRouter(prefix="/tutor", tags=["tutor"])
    previews = PreviewCache()
    settings_lock = Lock()

    @routes.get("/settings")
    def get_settings():
        try:
            with settings_lock:
                settings = _settings(store)
                has_key = bool(_read_key(_endpoint(settings.base_url)))
            return dict(settings.data(), has_key=has_key)
        except TutorProblem as exc:
            raise HTTPException(exc.status, str(exc)) from None

    @routes.put("/settings")
    def save_settings(data: Any = Body(...)):
        try:
            with settings_lock:
                settings, patch, key = _updated_settings(_settings(store), data)
                endpoint = _endpoint(settings.base_url)
                old_key = _read_key(endpoint)
                change_key = bool(key) or patch.remove_key
                if change_key:
                    _write_key(endpoint, key)
                try:
                    store.set_settings({"tutor": settings.data()})
                except Exception:
                    if change_key:
                        _write_key(endpoint, old_key)
                    raise HTTPException(503, "导师设置保存失败，请重试。") from None
            return dict(settings.data(), has_key=bool(key if change_key else old_key))
        except TutorProblem as exc:
            raise HTTPException(exc.status, str(exc)) from None

    def connection_details(data: Any) -> tuple[str, str, str]:
        with settings_lock:
            settings, patch, key = _updated_settings(_settings(store), data)
            endpoint = _ready(settings)
            return endpoint, settings.model, "" if patch.remove_key else key or _read_key(endpoint)

    @routes.post("/test")
    async def check_connection(data: Any = Body(default={})):
        try:
            endpoint, model, key = await run_in_threadpool(connection_details, data)
            await test_connection(endpoint, model, key)
        except TutorProblem as exc:
            raise HTTPException(exc.status, str(exc)) from None
        return {"ok": True}

    @routes.post("/context")
    async def context(data: ContextInput, request: Request):
        question = data.question.strip()
        if not question:
            raise HTTPException(422, "请输入想问的问题。")
        def read_settings():
            with settings_lock:
                return _settings(store)
        settings = await run_in_threadpool(read_settings)
        if watch_disconnect:
            def prepare(stop):
                def lookup(query, limit):
                    return [] if stop.is_set() else search(query, limit=limit, stop=stop, prompt=question, doc_id=data.doc)
                return _context_materials(store, lookup, data, settings)
            items = await cancellable(request, prepare)
            if items is None:
                return {"cancelled": True}
        else:
            items = await run_in_threadpool(_context_materials, store, search, data, settings)
        preview_id = previews.save(question, items, settings.preview_stamp())
        return {"preview_id": preview_id, "items": [item.public() for item in items],
                "expires_in": PREVIEW_SECONDS, "target": {"base_url": settings.base_url, "model": settings.model}}

    @routes.post("/chat")
    def chat(data: ChatInput):
        preview = previews.find(data.preview_id)
        if not preview:
            raise HTTPException(409, "本次资料预览已过期，请重新预览。")
        selected = set(data.include)
        if selected - {item.id for item in preview.items}:
            raise HTTPException(422, "发送的资料与本次预览不一致。")
        items = tuple(item for item in preview.items if item.id in selected)
        if any(item.note_id for item in items) and not notes_still_public(items, store.snapshot()):
            raise HTTPException(409, "有学习记录已被修改，请重新预览资料。")
        try:
            with settings_lock:
                settings = _settings(store)
                if settings.preview_stamp() != preview.settings:
                    raise TutorProblem("导师设置已更新，请重新预览资料。", 409)
                endpoint = _ready(settings)
                key = _read_key(endpoint)
        except TutorProblem as exc:
            raise HTTPException(exc.status, str(exc)) from None
        messages = model_messages(preview.question, items, settings.depth)
        return TutorStream(stream_answer(endpoint, settings.model, key, messages, items))

    return routes
