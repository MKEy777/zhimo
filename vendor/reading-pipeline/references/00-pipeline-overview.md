# 00 — Pipeline Overview

Full 5-layer flow, request triage, end-of-run checklist. Read this before executing any other stage.

## 1. The 5-Layer Pipeline (canonical names)

| Layer | Name | Output | Location | Mandatory? |
| --- | --- | --- | --- | --- |
| L0 | Raw Extract | txt + headings.md + index.json | `${SCRATCH_PATH}/<project>/` | Yes |
| L1 | Question Match | `<slug>-relevance.json` | `${SCRATCH_PATH}/<project>/` | Yes (gate) |
| L2 | Single-Book Distillation | reading-note | `01_Raw/OpenClaw编译记录/<date>-<slug>.md` | Yes |
| L3 | Concept Aggregation | wiki-concept (one or more) | `02_Wiki/概念与模型/<concept>.md` | Conditional |
| L3.5 | Cross-Book Synthesis | topic-map | `02_Wiki/书籍深度编译/<topic>-cross-book-synthesis.md` | Conditional |
| L4 | Method / Skill | Codex skill body + Obsidian pointer card | `${CODEX_SKILLS_PATH}/<slug>/` + `02_Wiki/方法与流程/<slug>.md` | Conditional |

"Conditional" means: driven by the L2 `Distillation Recommendation` field. `archive_only` stops at L2. Other values trigger L3 / L4 paths.

## 2. Request Triage

When invoked, classify the request first. Different entry points use different reference files.

| Request shape | Entry path | Primary refs |
| --- | --- | --- |
| "Read this new book" / "ingest this PDF" | A. Full ingest | 10 → 20 → 30 → 40 → (50) → (60) |
| "Add this book to the [topic] cluster" | B. Incremental merge | 70 → 30 → 40 → 50 update → (60) |
| "Re-distill / audit the existing concepts" | C. Quarterly re-distillation | 80 → 40 → 50 |
| "Lint / check quality of existing reading-notes" | D. Quality audit | 80 |
| "Create a Codex skill from these concepts" | E. Skill extraction | 60 |
| "Just tell me what's in this book" (no save) | Refuse politely | (this pipeline is for durable knowledge, not casual summaries) |

## 3. End-to-End Flow (Request Shape A — Full Ingest)

```
Receive book file
   │
   ▼
Step 1 — Decide whether to ingest
   • Confirm at least one of 5 RQs is plausibly relevant
   • Confirm Noah has a Reading goal (if not, defer)
   • Decide topic cluster (new vs existing)
   │
   ▼
Step 2 — L0 Extract  (ref: 10-l0-extraction.md)
   • epub/pdf → txt + headings.md + index.json
   • Quality gates: chars threshold, headings count, valid JSON
   │
   ▼
Step 3 — L1 Question Match  (ref: 20-l1-question-match.md)
   • RQ × chapter matrix → relevance.json
   • Decide depth: L2-full / L2-targeted / L2-skim / skip
   │
   ▼
Step 4 — L2 Distillation  (ref: 30-l2-single-book.md)
   • Use template: 07_Templates/深度阅读分析模板.md
   • 9 mandatory sections
   • Citations resolved (anchors to headings.md)
   • Differential Value vs already-read books
   • Distillation Recommendation set
   │
   ▼
Step 5 — Promote per Distillation Recommendation
   ├── archive_only ──► stop
   │
   ├── extract_new_concept / merge_into_concept
   │     ref: 40-l3-concept-aggregation.md
   │     • Uniqueness grep before create
   │     • Convergence / Divergence / Synthesis sections
   │     • Triggers section for future agent retrieval
   │
   ├── extract_new_skill / merge_into_skill
   │     ref: 60-l4-skill-distillation.md
   │     • Codex skill body + Obsidian pointer card
   │     • source_concepts double-linked
   │
   └── (if cluster has ≥2 books with shared topic)
         ref: 50-l3-5-cross-book-synthesis.md
         • Authority Matrix
         • Divergences (no flattening)
         • Concept Index, Skill Index
   │
   ▼
Step 6 — Index updates
   • _meta/reading-index.md
   • _meta/agent-routing-index.md (if new skill or new top-level concept)
   • _meta/knowledge-change-log.md (for major changes)
   │
   ▼
Step 7 — End-of-run summary to Noah
```

## 4. End-of-Run Summary Template

Every full pipeline run must end with a summary like:

```
Reading pipeline complete for "<book title>"

L2 reading-note created:  01_Raw/OpenClaw编译记录/2026-MM-DD-<slug>.md
RQ matches:               RQ1, RQ3
Depth:                    L2-full
Citations resolved:       12/12
Differential value:       baseline (first book in <topic>) OR compared against [<books>]

L3 actions:
  - Created: 02_Wiki/概念与模型/Evidence Matrix.md  (Synthesis pending — Noah review needed)
  - Merged: 02_Wiki/概念与模型/Investment Thesis Tree.md  (tag: REFINES, +2 sources)

L3.5 actions:
  - Updated: 02_Wiki/书籍深度编译/投资尽职调查-cross-book-synthesis.md  (Authority Matrix +1 row)

L4 actions:
  - No skill change (book2skill recommendation: merge into existing).
  - Updated reference: ${CODEX_SKILLS_PATH}/private-equity-investment-dd/references/book-fusion-coverage.md

Open decisions requiring Noah:
  - "Evidence Matrix" page Synthesis section is currently empty. Draft prepared in <path>. Please review.
  - Book's chapter §5 contradicts existing wiki-concept "X" — Divergences table updated; consider Synthesis rewrite.

Index updates: reading-index ✓, agent-routing-index (n/a)
```

## 5. Critical Failure Modes (don't do these)

- **Skipping RQ-match**: leads to reading books that don't connect to current work. The gate exists to prevent this.
- **Treating L2 as the endpoint**: L2 is raw. The value is in L3 / L4. If you stop at L2 without a Distillation Recommendation, you have produced a high-effort summary, not a knowledge asset.
- **Forking concepts**: creating "Evidence Matrix" while "证据矩阵" already exists. Always grep aliases first.
- **Empty Synthesis**: creating a L3 page with sources but no Noah judgment. Either get the judgment, or merge into an existing page, or do not create.
- **Skill without pointer**: creating `${CODEX_SKILLS_PATH}/foo/SKILL.md` without `02_Wiki/方法与流程/foo.md`. Obsidian-side agents won't find it.
- **Flattening conflicts**: writing cross-book Synthesis without explicit Divergences. The whole point of cross-book is the tension.

## 6. Where to Find Things (quick lookup)

| Thing | Location |
| --- | --- |
| Pipeline schema (authoritative) | `${VAULT_PATH}/${PATHS.SCHEMA}/reading-pipeline-schema.md` |
| Obsidian vault root | `${VAULT_PATH}/` |
| Research questions | `${VAULT_PATH}/${PATHS.RESEARCH_QUESTIONS}/` |
| Scratch workspace | `${SCRATCH_PATH}/` |
| Existing PE DD scratch sample | `${SCRATCH_PATH}/private-equity-dd-books/` |
| Knowledge classification schema | `${VAULT_PATH}/${PATHS.SCHEMA}/knowledge-classification-schema.md` |
| Templates | `${VAULT_PATH}/${PATHS.TEMPLATES}/` |
| Codex skills root | `${CODEX_SKILLS_PATH}/` |
| book2skill decision rubric | `${VAULT_PATH}/${PATHS.L3_5_CROSS_BOOK}/01_book2skill合并建议.md` |
