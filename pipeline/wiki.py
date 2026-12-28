from __future__ import annotations

import shutil
import subprocess
from datetime import date
from pathlib import Path
from typing import Any

from pipeline.paths import (
    BOOK_TO_SKILL_DIR,
    L0_PROJECT,
    READING_PIPELINE_DIR,
    ROOT,
    WIKI_DIR,
    l0_project_dir,
)

VAULT_PATHS = {
    "l2_reading_notes": "01_Raw/reading-notes",
    "l3_concepts": "02_Wiki/concepts",
    "l3_5_cross_book": "02_Wiki/cross-book",
    "l4_skill_pointers": "02_Wiki/methods",
    "research_questions": "03_Areas/research-questions",
    "templates": "07_Templates",
    "schema": "_meta",
    "routing_index": "_meta/agent-routing-index.md",
    "reading_index": "_meta/reading-index.md",
    "change_log": "_meta/knowledge-change-log.md",
    "skipped_archive": "99_Archive/reading-skipped",
    "archived": "99_Archive",
}

DEFAULT_RQS = [
    {
        "id": "RQ1-value",
        "text": "价值如何形成、计量，并表现为价格？",
        "keywords": ["价值", "价格", "劳动", "效用", "value", "price", "labour", "labor", "utility"],
    },
    {
        "id": "RQ2-capital",
        "text": "资本积累如何影响分配、危机与长期增长？",
        "keywords": ["资本", "积累", "分配", "利润", "capital", "accumulation", "distribution"],
    },
    {
        "id": "RQ3-institutions",
        "text": "制度如何塑造经济绩效与变迁路径？",
        "keywords": ["制度", "产权", "交易费用", "institution", "property", "transaction"],
    },
    {
        "id": "RQ4-technology",
        "text": "技术变革如何改变劳动、产业与权力结构？",
        "keywords": ["技术", "创新", "产业", "劳动", "technology", "innovation", "progress"],
    },
    {
        "id": "RQ5-subjective-value",
        "text": "主观价值论与客观价值论在哪些前提上不可通约？",
        "keywords": ["边际效用", "自然价值", "主观", "marginal", "wieser", "维塞尔"],
    },
]


def init_wiki() -> dict[str, Any]:
    created = []
    for rel in VAULT_PATHS.values():
        path = WIKI_DIR / rel
        target = path if path.suffix == "" else path.parent
        target.mkdir(parents=True, exist_ok=True)
        created.append(str(target))
    _copy_templates()
    _write_research_questions()
    _write_meta()
    _write_reading_pipeline_config()
    links = _link_skills()
    l0_project_dir().mkdir(parents=True, exist_ok=True)
    return {
        "vault": str(WIKI_DIR),
        "scratch": str(l0_project_dir()),
        "config": str(READING_PIPELINE_DIR / "config.yaml"),
        "skills": links,
        "created": sorted(set(created)),
    }


def write_l2_stub(slug: str, title: str) -> Path:
    folder = WIKI_DIR / VAULT_PATHS["l2_reading_notes"]
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{date.today().isoformat()}-{slug}-L2.md"
    existing = list(folder.glob(f"*-{slug}-L2.md"))
    if existing:
        return existing[0]
    template = READING_PIPELINE_DIR / "templates" / "L2-single-book-reading-note.md"
    body = template.read_text(encoding="utf-8") if template.exists() else f"# {title}\n"
    body = body.replace("{{title}}", title).replace("<slug>", slug)
    body = body.replace("{{date:YYYY-MM-DD}}", date.today().isoformat())
    path.write_text(body, encoding="utf-8")
    return path


def write_l35_stub(topic: str = "political-economy") -> Path:
    folder = WIKI_DIR / VAULT_PATHS["l3_5_cross_book"]
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{topic}-cross-book-synthesis.md"
    if path.exists():
        return path
    template = READING_PIPELINE_DIR / "templates" / "L3.5-cross-book-synthesis.md"
    body = template.read_text(encoding="utf-8") if template.exists() else f"# {topic}\n"
    body = body.replace("{{title}}", topic).replace("<topic-slug, 如 投资尽职调查 / 品牌战略 / 战略思维>", topic)
    body = body.replace("{{date:YYYY-MM-DD}}", date.today().isoformat())
    path.write_text(body, encoding="utf-8")
    return path


def load_research_questions() -> list[dict[str, Any]]:
    folder = WIKI_DIR / VAULT_PATHS["research_questions"]
    questions = []
    if folder.exists():
        for path in sorted(folder.glob("*.md")):
            text = path.read_text(encoding="utf-8")
            qid = path.stem
            body_lines = []
            keywords: list[str] = []
            for line in text.splitlines():
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if stripped.lower().startswith("keywords:"):
                    keywords = [item.strip() for item in stripped.split(":", 1)[1].split(",") if item.strip()]
                    continue
                body_lines.append(stripped)
            body = "\n".join(body_lines).strip()
            questions.append(
                {
                    "id": qid,
                    "text": body or qid,
                    "keywords": keywords or _keywords_from_text(body or qid),
                }
            )
    return questions or DEFAULT_RQS


def _copy_templates() -> None:
    dest = WIKI_DIR / VAULT_PATHS["templates"]
    dest.mkdir(parents=True, exist_ok=True)
    src = READING_PIPELINE_DIR / "templates"
    if not src.exists():
        return
    for path in src.glob("*.md"):
        target = dest / path.name
        if not target.exists():
            shutil.copy2(path, target)
    schema_src = READING_PIPELINE_DIR / "schema"
    schema_dest = WIKI_DIR / VAULT_PATHS["schema"]
    schema_dest.mkdir(parents=True, exist_ok=True)
    if schema_src.exists():
        for path in schema_src.glob("*.md"):
            target = schema_dest / path.name
            if not target.exists():
                shutil.copy2(path, target)


def _write_research_questions() -> None:
    folder = WIKI_DIR / VAULT_PATHS["research_questions"]
    folder.mkdir(parents=True, exist_ok=True)
    for item in DEFAULT_RQS:
        path = folder / f"{item['id']}.md"
        if path.exists():
            continue
        path.write_text(
            f"# {item['id']}\n\n{item['text']}\n\nkeywords: {', '.join(item['keywords'])}\n",
            encoding="utf-8",
        )


def _write_meta() -> None:
    index = WIKI_DIR / VAULT_PATHS["reading_index"]
    index.parent.mkdir(parents=True, exist_ok=True)
    if not index.exists():
        index.write_text("# Reading index\n\n", encoding="utf-8")
    log = WIKI_DIR / VAULT_PATHS["change_log"]
    if not log.exists():
        log.write_text("# Knowledge change log\n\n", encoding="utf-8")
    routing = WIKI_DIR / VAULT_PATHS["routing_index"]
    if not routing.exists():
        routing.write_text(
            "# Agent routing\n\n- L2: `01_Raw/reading-notes/`\n- L3: `02_Wiki/concepts/`\n- L3.5: `02_Wiki/cross-book/`\n",
            encoding="utf-8",
        )


def _write_reading_pipeline_config() -> None:
    config = READING_PIPELINE_DIR / "config.yaml"
    vault = WIKI_DIR.as_posix()
    scratch = (ROOT / "work" / "scratch").as_posix()
    lines = [
        f'vault_path: "{vault}"',
        f'scratch_path: "{scratch}"',
        "paths:",
    ]
    for key, value in VAULT_PATHS.items():
        lines.append(f'  {key}: "{value}"')
    lines.extend(
        [
            f'codex_skills_path: "{(ROOT / ".cursor" / "skills").as_posix()}"',
            "research_questions:",
        ]
    )
    for item in DEFAULT_RQS:
        lines.append(f'  - id: {item["id"]}')
        lines.append(f'    text: "{item["text"]}"')
    lines.extend(
        [
            "battlefronts:",
            "  - id: political-economy",
            '    label: "政治经济学"',
            '    keywords: ["价值", "资本", "制度", "技术", "分配"]',
            "canonical_domains:",
            "  - political_economy",
            "  - institutional_economics",
            "  - history_of_thought",
            "extraction:",
            "  epub:",
            '    primary: "book-to-skill"',
            '    fallback: "pandoc"',
            "  pdf:",
            '    primary: "docling"',
            '    fallback: "pymupdf"',
            "  scanned_pdf:",
            '    primary: "maas-qwen3.8-flash"',
            '    fallback: "none"',
            "locale:",
            '  primary_language: "zh-CN"',
            "  bilingual_aliases: true",
            f'project: "{L0_PROJECT}"',
            "",
        ]
    )
    config.write_text("\n".join(lines), encoding="utf-8")


def _link_skills() -> dict[str, str]:
    skills = ROOT / ".cursor" / "skills"
    skills.mkdir(parents=True, exist_ok=True)
    linked = {}
    for name, source in (
        ("reading-pipeline", READING_PIPELINE_DIR),
        ("book-to-skill", BOOK_TO_SKILL_DIR),
    ):
        dest = skills / name
        linked[name] = _ensure_dir_link(dest, source)
    return linked


def _ensure_dir_link(dest: Path, source: Path) -> str:
    if dest.exists() or dest.is_symlink():
        return str(dest)
    try:
        dest.symlink_to(source, target_is_directory=True)
        return str(dest)
    except OSError:
        pass
    result = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(dest), str(source)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if dest.exists():
        return str(dest)
    shutil.copytree(source, dest, dirs_exist_ok=True)
    return f"{dest} (copied; junction failed: {result.stderr.strip()})"


def _keywords_from_text(text: str) -> list[str]:
    words = []
    for token in text.replace("，", " ").replace("。", " ").replace("、", " ").split():
        cleaned = token.strip(" :：,.;；")
        if len(cleaned) >= 2:
            words.append(cleaned)
    return words[:12]
