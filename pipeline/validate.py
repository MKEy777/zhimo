from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from pipeline.paths import OUTPUT_DIR, WORK_DIR, book_output_dir
from pipeline.schemas import CLAIM_READY_REQUIRED, CLAIM_REQUIRED, CLAIM_VOICES, PACK_REQUIRED


def validate_pack(path: Path) -> list[str]:
    errors: list[str] = []
    try:
        pack = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [f"{path}: JSON 无法解析 ({exc})"]
    if not isinstance(pack, dict):
        return [f"{path}: 根节点必须是对象"]
    for key in PACK_REQUIRED:
        if key not in pack:
            errors.append(f"{path}: 缺少字段 {key}")
    claims = pack.get("claims")
    status = pack.get("status")
    if status not in {"ready", "draft", "pending"}:
        errors.append(f"{path}: status 应为 pending / draft / ready")
    if status == "pending" and (not isinstance(claims, list) or not claims):
        return errors
    if not isinstance(claims, list) or not claims:
        errors.append(f"{path}: claims 不能为空")
        return errors
    if status == "ready" and not str(pack.get("overview") or "").strip():
        errors.append(f"{path}: ready 包必须有 overview")
    source_text = _source_text(pack)
    seen: set[str] = set()
    required = CLAIM_READY_REQUIRED if status == "ready" else CLAIM_REQUIRED
    for index, claim in enumerate(claims, start=1):
        prefix = f"{path}: claims[{index}]"
        if not isinstance(claim, dict):
            errors.append(f"{prefix} 必须是对象")
            continue
        for key in required:
            value = claim.get(key)
            if value in (None, "", []):
                errors.append(f"{prefix} 缺少 {key}")
        if status == "ready" and claim.get("voice") not in CLAIM_VOICES:
            errors.append(f"{prefix} voice 应为 author / reported / gloss")
        claim_id = str(claim.get("id") or "")
        if claim_id in seen:
            errors.append(f"{prefix} id 重复: {claim_id}")
        seen.add(claim_id)
        anchors = claim.get("anchors") or []
        if not isinstance(anchors, list) or not anchors:
            errors.append(f"{prefix} 必须至少有一个出处锚点")
            continue
        errors.extend(_anchor_errors(prefix, anchors, status, source_text))
    if status == "ready":
        for index, item in enumerate(pack.get("glossary") or [], start=1):
            if not isinstance(item, dict):
                continue
            errors.extend(
                _anchor_errors(
                    f"{path}: glossary[{index}]",
                    item.get("anchors") or [],
                    status,
                    source_text,
                    require_anchor=False,
                )
            )
    return errors


def _source_text(pack: dict[str, Any]) -> str:
    slug = str(pack.get("book_id") or "")
    path = WORK_DIR / slug / "book.md"
    if slug and path.exists():
        return path.read_text(encoding="utf-8")
    return ""


def _anchor_errors(
    prefix: str,
    anchors: list[Any],
    status: str | None,
    source_text: str,
    require_anchor: bool = True,
) -> list[str]:
    errors: list[str] = []
    if require_anchor and (not isinstance(anchors, list) or not anchors):
        errors.append(f"{prefix} 必须至少有一个出处锚点")
        return errors
    if not isinstance(anchors, list):
        return errors
    for anchor in anchors:
        if not isinstance(anchor, dict):
            errors.append(f"{prefix} 锚点必须是对象")
            continue
        if not (anchor.get("page") or anchor.get("chapter") or anchor.get("href")):
            errors.append(f"{prefix} 锚点需要 page、chapter 或 href")
        quote = str(anchor.get("quote") or "").strip()
        if status == "ready" and not quote:
            errors.append(f"{prefix} ready 锚点必须有短引文 quote")
        if len(quote) > 100:
            errors.append(f"{prefix} quote 超过 100 字")
        if status == "ready" and quote and source_text and quote not in source_text:
            errors.append(f"{prefix} quote 不在 book.md 中: {quote}")
    return errors


def validate_all() -> dict[str, Any]:
    results = []
    ok = True
    if not OUTPUT_DIR.exists():
        return {"ok": False, "books": [], "errors": ["output/ 不存在"]}
    for pack_path in sorted(OUTPUT_DIR.glob("*/pack.json")):
        errors = validate_pack(pack_path)
        ready = not errors and json.loads(pack_path.read_text(encoding="utf-8")).get("status") == "ready"
        if errors:
            ok = False
        results.append(
            {
                "slug": pack_path.parent.name,
                "path": str(pack_path),
                "ok": not errors,
                "ready": ready,
                "errors": errors,
            }
        )
    return {"ok": ok and bool(results), "books": results}


def load_ready_packs() -> list[dict[str, Any]]:
    packs = []
    for item in validate_all().get("books", []):
        if item["ready"]:
            packs.append(json.loads(Path(item["path"]).read_text(encoding="utf-8")))
    return packs


def pack_path_for(slug: str) -> Path:
    return book_output_dir(slug) / "pack.json"
