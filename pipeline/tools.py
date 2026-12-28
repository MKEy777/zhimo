from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path
from typing import Any

from pipeline.paths import (
    BOOK_TO_SKILL_DIR,
    DOCLING_MODELS_DIR,
    READING_PIPELINE_DIR,
    ROOT,
)

QMD_MODEL_NAMES = (
    "embeddinggemma-300M-Q8_0.gguf",
    "qmd-query-expansion-1.7B-q4_k_m.gguf",
    "qwen3-reranker-0.6b-q8_0.gguf",
)
DOCLING_REQUIRED = (
    "docling-project--docling-layout-heron",
    "docling-project--docling-models",
)


def which_pandoc() -> str | None:
    return shutil.which("pandoc")


def which_qmd() -> str | None:
    for name in ("qmd.cmd", "qmd"):
        found = shutil.which(name)
        if found:
            return found
    appdata = os.environ.get("APPDATA")
    if appdata:
        candidate = Path(appdata) / "npm" / "qmd.cmd"
        if candidate.exists():
            return str(candidate)
    return None


def which_ebook_convert() -> str | None:
    return shutil.which("ebook-convert")


def has_module(name: str) -> bool:
    try:
        __import__(name)
        return True
    except ImportError:
        return False


def qmd_models_dir() -> Path:
    return Path.home() / ".cache" / "qmd" / "models"


def qmd_models_ready() -> dict[str, Any]:
    folder = qmd_models_dir()
    found = []
    missing = []
    if folder.exists():
        names = {path.name.lower() for path in folder.glob("*.gguf")}
        for needle in QMD_MODEL_NAMES:
            hit = any(needle.lower() in name or name.endswith(needle.lower()) for name in names)
            # filenames are prefixed, e.g. hf_ggml-org_embeddinggemma-300M-Q8_0.gguf
            if not hit:
                hit = any(needle.split(".")[0].lower() in name for name in names)
            (found if hit else missing).append(needle)
    else:
        missing = list(QMD_MODEL_NAMES)
    return {
        "dir": str(folder),
        "ready": not missing,
        "found": found,
        "missing": missing,
    }


def docling_models_ready() -> dict[str, Any]:
    missing = [name for name in DOCLING_REQUIRED if not (DOCLING_MODELS_DIR / name).is_dir()]
    extras = []
    if DOCLING_MODELS_DIR.exists():
        extras = sorted(path.name for path in DOCLING_MODELS_DIR.iterdir() if path.is_dir())
    return {
        "dir": str(DOCLING_MODELS_DIR),
        "ready": not missing and DOCLING_MODELS_DIR.is_dir(),
        "missing": missing,
        "present": extras,
    }


def vendor_ready() -> dict[str, Any]:
    reading = (READING_PIPELINE_DIR / "SKILL.md").exists()
    book_to_skill = (BOOK_TO_SKILL_DIR / "scripts" / "extract.py").exists()
    config = (READING_PIPELINE_DIR / "config.yaml").exists()
    skill_link = (ROOT / ".cursor" / "skills" / "reading-pipeline" / "SKILL.md").exists()
    return {
        "reading_pipeline": reading,
        "reading_pipeline_config": config,
        "reading_pipeline_skill": skill_link,
        "book_to_skill": book_to_skill,
    }


def chain_status() -> dict[str, Any]:
    qmd_bin = which_qmd()
    pandoc = which_pandoc()
    return {
        "python": sys.version.split()[0],
        "root": str(ROOT),
        "pymupdf": has_module("pymupdf"),
        "requests": has_module("requests"),
        "docling": has_module("docling"),
        "ebooklib": has_module("ebooklib"),
        "pandoc": bool(pandoc),
        "pandoc_path": pandoc,
        "qmd": bool(qmd_bin),
        "qmd_path": qmd_bin,
        "ebook_convert": bool(which_ebook_convert()),
        "docling_models": docling_models_ready(),
        "qmd_models": qmd_models_ready(),
        "vendor": vendor_ready(),
    }
