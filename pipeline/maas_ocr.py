from __future__ import annotations

import base64
import io
import os
import time
from typing import Any

import requests
from PIL import Image

from pipeline.envfile import load_env
from pipeline.layout import PageLayout
from pipeline.textutil import (
    collapse_blank_lines,
    join_wrapped_lines,
    looks_like_page_number,
    normalize_ws,
)

DEFAULT_BASE_URL = "https://maas-api.antdigital.com/v1"
DEFAULT_MODEL = "qwen3.8-flash"
OCR_PROMPT = (
    "请完整识别这一页扫描件中的全部文字，按阅读顺序输出。"
    "保留页码、标题、段落和脚注。不要总结，不要翻译，不要补充原文没有的内容。"
)
RETRY_STATUS = {429, 500, 502, 503, 504}


class MaasOcrError(RuntimeError):
    pass


def maas_settings() -> dict[str, str]:
    load_env()
    return {
        "api_key": os.environ.get("MAAS_API_KEY", "").strip(),
        "base_url": os.environ.get("MAAS_BASE_URL", DEFAULT_BASE_URL).strip().rstrip("/"),
        "model": os.environ.get("MAAS_OCR_MODEL", DEFAULT_MODEL).strip() or DEFAULT_MODEL,
    }


def maas_configured() -> bool:
    settings = maas_settings()
    return bool(settings["api_key"] and settings["base_url"] and settings["model"])


def ocr_page_image(image: Image.Image, page: int) -> tuple[PageLayout, dict[str, Any]]:
    settings = maas_settings()
    if not settings["api_key"]:
        raise MaasOcrError("缺少 MAAS_API_KEY。把密钥写进项目根目录的 .env。")

    payload = {
        "model": settings["model"],
        "temperature": 0,
        "max_tokens": 4096,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "image_url",
                        "image_url": {"url": _jpeg_data_url(image)},
                    },
                    {"type": "text", "text": OCR_PROMPT},
                ],
            }
        ],
    }
    body = _post_chat(settings, payload)
    text = _message_text(body)
    layout = layout_from_maas_text(text, page)
    usage = body.get("usage") if isinstance(body.get("usage"), dict) else {}
    meta = {
        "backend": "maas",
        "model": settings["model"],
        "raw_text": text,
        "usage": usage,
        "finish_reason": ((body.get("choices") or [{}])[0] or {}).get("finish_reason"),
    }
    return layout, meta


def layout_from_maas_text(text: str, page: int) -> PageLayout:
    cleaned = collapse_blank_lines(text or "")
    header = None
    footer = None
    body: list[str] = []
    footnotes: list[str] = []
    paragraphs = [part.strip() for part in cleaned.split("\n\n") if part.strip()]
    for index, paragraph in enumerate(paragraphs):
        lines = [normalize_ws(line) for line in paragraph.splitlines() if normalize_ws(line)]
        if not lines:
            continue
        merged = join_wrapped_lines(lines)
        for item in merged:
            note = _footnote_text(item)
            if note is not None:
                footnotes.append(note)
                continue
            if index == 0 and looks_like_page_number(item):
                header = item
                continue
            body.append(item)
    if body and looks_like_page_number(body[-1]) and len(paragraphs) > 1:
        footer = body.pop()
    return PageLayout(page=page, body=body, footnotes=footnotes, header=header, footer=footer)


def _footnote_text(item: str) -> str | None:
    for prefix in ("> 脚注:", "> 脚注：", "脚注:", "脚注："):
        if item.startswith(prefix):
            return normalize_ws(item[len(prefix) :])
    return None


def _jpeg_data_url(image: Image.Image) -> str:
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, format="JPEG", quality=85)
    encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{encoded}"


def _post_chat(settings: dict[str, str], payload: dict[str, Any]) -> dict[str, Any]:
    url = settings["base_url"] + "/chat/completions"
    headers = {
        "Authorization": f"Bearer {settings['api_key']}",
        "Content-Type": "application/json",
    }
    last_error = "MaaS OCR 请求失败"
    for attempt in range(1, 4):
        try:
            response = requests.post(url, headers=headers, json=payload, timeout=120)
        except requests.RequestException as exc:
            last_error = f"MaaS OCR 网络错误: {exc.__class__.__name__}"
            time.sleep(attempt * 2)
            continue
        if response.status_code in RETRY_STATUS and attempt < 3:
            time.sleep(attempt * 2)
            last_error = f"MaaS OCR HTTP {response.status_code}"
            continue
        try:
            body = response.json()
        except ValueError as exc:
            raise MaasOcrError(f"MaaS OCR 返回了非 JSON 响应，HTTP {response.status_code}") from exc
        if response.status_code != 200:
            message = _error_message(body) or f"HTTP {response.status_code}"
            raise MaasOcrError(f"MaaS OCR 调用失败: {message}")
        return body
    raise MaasOcrError(last_error)


def _message_text(body: dict[str, Any]) -> str:
    choices = body.get("choices") or []
    if not choices:
        raise MaasOcrError("MaaS OCR 没有返回 choices")
    message = (choices[0] or {}).get("message") or {}
    content = message.get("content")
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text") or ""))
            elif isinstance(item, str):
                parts.append(item)
        content = "\n".join(parts)
    text = str(content or "").strip()
    if not text:
        raise MaasOcrError("MaaS OCR 返回空文本")
    return text


def _error_message(body: dict[str, Any]) -> str:
    error = body.get("error")
    if isinstance(error, dict):
        return str(error.get("message") or error.get("code") or "")
    if isinstance(error, str):
        return error
    return str(body.get("message") or "")
