"""Serve the reading interface and its same-origin, single-user API."""
from __future__ import annotations

import asyncio
import logging
import os
import re
import secrets
import threading
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

from pipeline.paths import ROOT
from pipeline.tools import qmd_models_ready, which_qmd
from . import store as storage
from . import tutor
from .catalog import Catalog, read
from .retrieval import Retrieval, cancellable

FRONTEND = Path(__file__).resolve().parents[1] / "frontend/dist"
log = logging.getLogger("zhimo")


class SearchArgs(BaseModel):
    query: str = Field(min_length=1, max_length=1500)
    scope: str = "all"
    limit: int = Field(20, ge=1, le=200)
    hybrid: bool = True


class Segment(BaseModel):
    i: int
    hash: str
    text: str
    start: int = Field(alias="from", ge=0)


class LocateArgs(BaseModel):
    doc: str
    i: int = 0
    hash: str = ""
    sample: str = ""
    quote: str = ""
    offset: int = Field(default=0, ge=0)
    before: str = ""
    after: str = ""
    parts: list[Segment] = Field(default_factory=list)
    candidate: int | None = None


def _characters(text: str) -> int:
    # DOM Range and JS string offsets are UTF-16 code units.
    return len(text.encode("utf-16-le")) // 2


def _segment_start(block: dict, fingerprint: str, text: str, offset: int) -> int | None:
    if fingerprint and block["hash"] == fingerprint:
        return offset
    position = block["text"].find(text) if text else -1
    if position < 0 or block["text"].find(text, position+1) >= 0:
        return None
    return _characters(block["text"][:position])


def _locate(doc, pos: LocateArgs) -> dict:
    blocks = doc.blocks
    i = max(0, min(pos.i, len(blocks)-1))
    matches = [b for b in blocks if pos.hash and b["hash"] == pos.hash]
    if not matches:
        term = pos.quote or pos.sample
        matches = [b for b in blocks if term and term in b["text"]]
    if len(matches) > 1:
        def score(b):
            n = b["i"]
            return (int(bool(pos.before) and n > 0 and blocks[n-1]["hash"] == pos.before) +
                    int(bool(pos.after) and n+1 < len(blocks) and blocks[n+1]["hash"] == pos.after))
        high = max(score(b) for b in matches)
        matches = [b for b in matches if score(b) == high]
    if pos.candidate is not None:
        matches = [b for b in matches if b["i"] == pos.candidate]

    valid = []
    for b in matches:
        n = b["i"]
        start = _segment_start(b, pos.hash, pos.quote or pos.sample, pos.offset)
        if start is None:
            continue
        parts = []
        for old in pos.parts:
            index = n + old.i - pos.i
            if not 0 <= index < len(blocks):
                break
            item = blocks[index]
            offset = _segment_start(item, old.hash, old.text, old.start)
            if offset is None:
                break
            parts.append({"i": index, "hash": item["hash"], "text": old.text,
                          "from": offset, "to": offset + _characters(old.text)})
        if len(parts) != len(pos.parts):
            continue
        place = {field: b.get(field) for field in ("i", "hash", "line", "page", "chapter", "unit")}
        place.update(doc=doc.id, offset=start, version=doc.version,
                     before=blocks[n-1]["hash"] if n else "",
                     after=blocks[n+1]["hash"] if n+1 < len(blocks) else "")
        valid.append({"i": n, "exact": True, "loc": place, "parts": parts})
    if len(valid) == 1:
        return valid[0]
    return dict(i=i, exact=False, alternatives=[item["i"] for item in valid[:10]])
def make_app(data: Path, *, root: Path = ROOT, stop=None) -> FastAPI:
    from .store import Store
    store = Store(data)
    catalog = Catalog(root, data)
    search = Retrieval(catalog)
    refresh_lock = threading.Lock()
    writes = asyncio.Lock()
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver"])
    app.state.token = secrets.token_urlsafe(28)
    app.state.closing = asyncio.Event() if stop is not None else None
    app.state.catalog = catalog
    app.state.store = store

    async def dispatch(request: Request, call_next):
        if request.url.path.startswith("/api/") and request.url.path != "/api/health":
            if not secrets.compare_digest(request.headers.get("x-zhimo", "").encode(), app.state.token.encode()):
                return JSONResponse({"detail": "会话已更新，请刷新阅读器。"}, status_code=403)
            if request.headers.get("origin") not in (None, f"http://{request.headers.get('host')}"):
                return JSONResponse({"detail": "请从本机阅读器发起操作。"}, status_code=403)
        response = await call_next(request)
        if request.url.path.endswith("/restore") and response.status_code == 200:
            # A stale tab (including pagehide during reload) must never replay
            # pre-restore data over a successfully restored database.
            app.state.token = secrets.token_urlsafe(28)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        if not request.url.path.startswith("/assets/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.middleware("http")
    async def protect(request: Request, call_next):
        path = request.url.path
        if request.method in {"PUT", "PATCH", "DELETE"} or (
            request.method == "POST" and (path == "/api/sessions" or path.startswith("/api/backups"))
        ):
            async with writes:
                return await dispatch(request, call_next)
        return await dispatch(request, call_next)

    @app.exception_handler(RequestValidationError)
    async def validation(request: Request, exc: RequestValidationError):
        if request.url.path.startswith(("/api/tutor", "/api/settings")):
            return JSONResponse({"detail": "请核对模型配置或输入长度。"}, status_code=422)
        return await request_validation_exception_handler(request, exc)

    @app.exception_handler(Exception)
    async def failure(request: Request, exc: Exception):
        log.error("%s %s: %s", request.method, request.url.path, type(exc).__name__)
        return JSONResponse({"detail": "本机操作失败，请检查数据目录和运行日志。"}, status_code=500)

    @app.get("/")
    async def index():
        page = read(FRONTEND / "index.html").replace("ZHIMO_LOCAL_TOKEN", app.state.token)
        return HTMLResponse(page, headers={"Content-Security-Policy":
            "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; "
            "style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self'; "
            "frame-ancestors 'none'; object-src 'none'; base-uri 'none'"})

    @app.get("/api/health")
    async def health():
        return {"product":"zhimo", "version":"2.1"}

    @app.get("/api/plan")
    async def plan():
        return catalog.rounds

    @app.get("/api/library")
    def library():
        return JSONResponse(catalog.info())

    @app.post("/api/library/refresh")
    def refresh():
        nonlocal catalog
        with refresh_lock:
            changed = catalog.revision != catalog.signature()
            if changed:
                updated = Catalog(root, data, previous=catalog)
                catalog = updated
                search.catalog = updated
                app.state.catalog = updated
            return dict(changed=changed, revision=catalog.revision)

    @app.get("/api/diagnostics")
    def diagnostics():
        index = root / ".qmd/index.sqlite"
        qmd = bool(which_qmd() and qmd_models_ready()["ready"] and index.exists())
        dated = qmd and any(p.exists() and p.suffix == ".md" and p.stat().st_mtime > index.stat().st_mtime
                            for p in catalog.by_path if p.name not in {"SKILL.md", "analysis.md"})
        log_file = data / "reader.log"
        errors = []
        if log_file.exists():
            with log_file.open("rb") as f:
                f.seek(max(0, log_file.stat().st_size-12000))
                errors = [x[:220] for x in f.read().decode("utf8", "replace").splitlines()
                          if " ERROR " in x and re.match(r"^\d{4}-\d\d-\d\d", x)][-4:]
        return dict(qmd=qmd, dated=dated, changed=catalog.signature()!=catalog.revision,
                    articles=len(catalog.docs), corrected=sum(bool(a.get("corrected")) for a in catalog.anchors.values()),
                    alternatives=sum(len(a["locations"]) > 1 for a in catalog.anchors.values()),
                    folder=str(data), errors=errors)

    def get_doc(doc_id):
        doc = catalog.docs.get(doc_id)
        if not doc:
            raise HTTPException(404, "这篇资料已移出当前书库。")
        return doc

    @app.get("/api/documents/{doc_id}")
    def document(doc_id: str):
        return JSONResponse(get_doc(doc_id).info())

    @app.get("/api/documents/{doc_id}/blocks")
    def blocks(doc_id: str, start: int = Query(0, ge=0), limit: int = Query(60, ge=1, le=300)):
        doc = get_doc(doc_id)
        return JSONResponse(catalog.blocks(doc, start, limit))

    @app.get("/api/documents/{doc_id}/percent")
    def percent(doc_id: str, value: int = Query(ge=0, le=100)):
        doc = get_doc(doc_id)
        at = int(doc.chars * value / 100)
        target = next((b for b in reversed(doc.blocks) if b["start"] <= at), doc.blocks[0])
        return dict(doc=doc.id, i=target["i"], offset=at-target["start"], dy=28)

    @app.get("/api/documents/{doc_id}/raw")
    def raw(doc_id: str):
        doc = get_doc(doc_id)
        if doc.kind == "term":
            return {"text": "# " + doc.title + "\n\n" + "\n\n".join(b["text"] for b in doc.blocks)}
        if doc.kind == "essay":
            raise HTTPException(404, "请在正文中查看。")
        return {"text": read(doc.path)}

    @app.post("/api/locate")
    def locate(body: LocateArgs):
        return _locate(get_doc(body.doc), body)

    @app.get("/api/concepts/{doc_id}")
    def concept(doc_id: str):
        doc = get_doc(doc_id)
        if doc.kind not in ("concept", "term"):
            raise HTTPException(404, "未收录此概念。")
        return JSONResponse(doc.info())

    @app.get("/api/claims")
    def claims():
        return JSONResponse(catalog.claims)

    @app.get("/api/sources/{anchor_id}")
    def source(anchor_id: str):
        anchor = catalog.anchors.get(anchor_id)
        if not anchor:
            raise HTTPException(404, "此引文暂未定位。")
        return anchor

    @app.post("/api/search")
    async def lookup(body: SearchArgs, request: Request):
        result = await cancellable(request, lambda stop: search.query(
            body.query, body.limit, body.scope, body.hybrid, stop
        ))
        return JSONResponse(result or {"mode":"cancelled", "hits":[]})

    @app.post("/api/quit")
    async def quit_app():
        if stop is not None:
            app.state.closing.set()
            asyncio.get_running_loop().call_later(0.5, stop)
        return {"ok": True}

    def document_title(doc_id: str) -> str:
        doc = catalog.docs.get(doc_id)
        if doc and doc.kind == "term":
            return doc.title + " · " + doc.meta["author"]
        if doc:
            return doc.title + (" · 单书笔记" if doc.kind == "note" else "")
        if re.fullmatch(r"custom[0-9]{1,6}", doc_id):
            index = int(doc_id[6:])
            custom = store.settings().get("custom", [])
            if isinstance(custom, list) and index < len(custom):
                return str(custom[index])
        return doc_id

    app.include_router(storage.router(store, document_title), prefix="/api")
    app.include_router(tutor.router(store, search.tutor, watch_disconnect=True), prefix="/api")
    app.mount("/assets", StaticFiles(directory=str(FRONTEND/"assets"), check_dir=False))
    return app
