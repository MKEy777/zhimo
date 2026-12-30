"""Read the editorial study order and worked comparisons independently of the theory graph."""
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field


class _Record(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, str_min_length=1)


class Route(_Record):
    title: str
    steps: list[str] = Field(min_length=2)


class Reading(_Record):
    terms: list[str] = Field(min_length=1)
    explanation: str


class Case(_Record):
    id: str = Field(pattern=r"^[a-z][a-z0-9-]*$")
    label: str
    question: str
    situation: str
    readings: list[Reading] = Field(min_length=2)
    conclusion: str


class Study(_Record):
    routes: list[Route]
    cases: list[Case]


def load_study(catalog, path: Path) -> dict:
    result = {"routes": [], "cases": []}
    if not path.is_file():
        return result
    catalog.files.add(path)
    try:
        data = Study.model_validate_json(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        catalog.lexicon_problems.append(f"{path.name} · {str(exc)[:260]}")
        return result

    by_id = {term.id: term for term in catalog.terms}
    assigned = set()
    for route in data.routes:
        ids = set(route.steps)
        missing = ids - by_id.keys()
        if missing or ids & assigned or len(ids) != len(route.steps):
            catalog.lexicon_problems.append(f"{route.title} · 学习顺序有重复或缺失的词条 {sorted(missing)}")
        elif len({by_id[k].meta["book"] for k in ids}) != 1:
            catalog.lexicon_problems.append(f"{route.title} · 请将不同著作分组")
        else:
            result["routes"].append(route.model_dump())
            assigned.update(ids)

    seen = set()
    for case in data.cases:
        if case.id in seen:
            catalog.lexicon_problems.append(f"{case.id} · 案例编号重复")
            continue
        seen.add(case.id)
        books = set()
        for reading in case.readings:
            if any(k not in by_id or not by_id[k].meta["citations"] for k in reading.terms):
                catalog.lexicon_problems.append(f"{case.label} · 案例所引词条或原文缺失")
                break
            sources = {by_id[k].meta["book"] for k in reading.terms}
            if len(sources) != 1 or books & sources:
                catalog.lexicon_problems.append(f"{case.label} · 每种解读须对应一本不同的著作")
                break
            books.update(sources)
        else:
            result["cases"].append(case.model_dump())
    return result
