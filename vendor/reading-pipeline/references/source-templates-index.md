# Source Templates Index

Canonical paths to every template and schema file used by this pipeline. When in doubt, open the template — do not improvise structure.

## Schemas (authoritative — read in full before edits)

| Schema | Path | Purpose |
| --- | --- | --- |
| Reading Pipeline Schema | `${VAULT_PATH}/${PATHS.SCHEMA}/reading-pipeline-schema.md` | The 5-layer spec. Source of truth for all layer definitions, frontmatter contracts, lint rules. |
| Knowledge Classification Schema | `${VAULT_PATH}/${PATHS.SCHEMA}/knowledge-classification-schema.md` | Folder contract, canonical type, canonical domain, routing rules. |
| Raw-Wiki-Schema 与 GAP 融合模型 | `${VAULT_PATH}/${PATHS.L4_SKILL_POINTERS}/Raw-Wiki-Schema与GAP融合模型.md` | Top-level model. The reading pipeline is its concrete instantiation. |
| book2skill 合并建议 | `${VAULT_PATH}/${PATHS.L3_5_CROSS_BOOK}/01_book2skill合并建议.md` | Decision rubric for L4 (new skill vs merge into existing). |

## Templates

| Layer | Template | Path |
| --- | --- | --- |
| L2 | 深度阅读分析模板 (single-book reading-note) | `${VAULT_PATH}/${PATHS.TEMPLATES}/深度阅读分析模板.md` |
| L3 | wiki-concept-multi-source (cross-book concept) | `${VAULT_PATH}/${PATHS.TEMPLATES}/wiki-concept-multi-source模板.md` |
| L3.5 | cross-book-synthesis (topic-map) | `${VAULT_PATH}/${PATHS.TEMPLATES}/cross-book-synthesis模板.md` |
| L4 | skill-pointer (Codex skill pointer card) | `${VAULT_PATH}/${PATHS.TEMPLATES}/skill-pointer模板.md` |

## Canonical Domains (use one of these in frontmatter)

From the knowledge classification schema:

- `knowledge_ops`
- `ai_tools`
- `strategy_research`
- `strategy_management`
- `industry_research`
- `brand_research`
- `management_ops`
- `investment_quant`
- `cross_border_business`
- `photography_accessories`
- `personal_context`
- `general_learning`
- `writing`

Do not invent synonyms. Use `ai_tools`, not `ai-productivity`. Do not leave `TBD`.

## Canonical Types Used by This Pipeline

- L2 produces: `reading-note`
- L3 produces: `wiki-concept`
- L3.5 produces: `topic-map`
- L4 (pointer card) produces: `method` (with `skill_kind: codex-skill-pointer`)
- Governance docs (schemas, change logs): `governance`

## Companion SOPs to Cross-Reference

- `02_Wiki/方法与流程/OpenClaw深度阅读编译流程.md` — operational SOP. Calls out to this skill.
- `02_Wiki/方法与流程/AI知识编译协议.md` — overall compilation protocol.
- `02_Wiki/方法与流程/Hermes阅读资料落库验收SOP-2026-04-30.md` — acceptance checklist.
- `02_Wiki/方法与流程/OpenClaw到Obsidian本土吸收流程.md` — Obsidian sync rules.

## Frontmatter Field Reference (most common)

```yaml
# L2 reading-note
type: reading-note
reading_depth: L2
source_book: "<slug>"
source_path: "${HOME}/Downloads/<source-filename>"
rq_matches: ["RQ1-...", "RQ3-..."]
differential_value_filled: true
citations_resolved: true
concepts_to_promote: ["Evidence Matrix", "Red-Flag Playbook"]
skill_target: "private-equity-investment-dd"
domain: <canonical-domain>
```

```yaml
# L3 wiki-concept
type: wiki-concept
concept: "<precise name, prefer English term if originated in English source>"
aliases: ["<Chinese synonym>", "<English synonym>"]
domain: [<canonical-domain>]
sources:
  - book: "<slug>"
    section: "§..."
    take: "<one-line contribution>"
related_concepts: []
used_by_skills: []
contradictions: []
last_redistilled: "YYYY-MM-DD"
```

```yaml
# L3.5 topic-map
type: topic-map
reading_depth: L3.5
topic: "<topic-slug>"
books_in_cluster:
  - book: "<slug>"
    role: primary | secondary | tertiary
derived_concepts: []
derived_skills: []
```

```yaml
# L4 pointer card
type: method
skill_kind: codex-skill-pointer
codex_skill_path: "${CODEX_SKILLS_PATH}/<slug>/SKILL.md"
codex_skill_slug: "<slug>"
source_concepts: []
source_books_topic: "<topic-slug>"
triggers: []
```
