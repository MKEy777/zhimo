# 90 — Prompt Templates

Concrete LLM prompts for each layer. These are not strict scripts — adapt them. But they ensure consistency across agent / runtime / session.

When invoking the skill, the agent should consult this reference and apply the relevant template for the layer it's currently in.

## How to use this file

Each template has:
- **Trigger**: when in the pipeline you reach for this prompt
- **Required inputs**: what must be in context
- **Prompt body**: the actual prompt text
- **Expected output shape**: what good output looks like
- **Variants**: special cases

Templates use `${VARIABLE}` for substitution. Common variables:
- `${VAULT_PATH}` — from config.yaml `vault_path`
- `${SCRATCH_PATH}` — from config.yaml `scratch_path`
- `${BOOK_SLUG}` — short identifier for the book
- `${RESEARCH_QUESTIONS}` — list of active RQs from config.yaml

---

## L0 — Raw Extract

### Trigger
User hands over a book file (epub/pdf/azw3) or article (long PDF/web/docx).

### Required inputs
- Source file path
- Project cluster slug (or "create new")

### Prompt body

```
You are about to perform L0 raw extraction. This is faithful extraction only —
no interpretation, no summarization.

Inputs:
- Source file: ${SOURCE_PATH}
- Cluster project: ${PROJECT_SLUG} (under ${SCRATCH_PATH}/${PROJECT_SLUG}/)
- Book slug: ${BOOK_SLUG} (e.g. "book3-pe-handbook")

Tasks:
1. Use the appropriate extraction tool for the file type:
   - .epub → docling (or pandoc -f epub -t plain)
   - .pdf (text) → docling (or pdftotext -layout)
   - .pdf (scanned) → docling with OCR (or ocrmypdf then pdftotext)
   - .azw3/.mobi → convert to EPUB via Calibre's ebook-convert first
2. Produce these three files in ${SCRATCH_PATH}/${PROJECT_SLUG}/:
   - ${BOOK_SLUG}.txt — full plain text, UTF-8
   - ${BOOK_SLUG}-headings.md — chapter/section outline, one heading per line,
     prefix "- ", indent 2 spaces per level
   - Update index.json (or create) — append entry with: slug, path (absolute),
     chars (count from .txt), headings (line count from -headings.md), sample
     (verbatim first 600-1500 chars, NOT summarized).

Do not:
- Summarize anything
- Skip front matter / TOC (L1 will filter)
- Write into ${VAULT_PATH} (L0 stays in scratch)

After completion, report:
- chars and headings count
- whether each L0 quality gate passes (see references/10-l0-extraction.md §5)
```

### Expected output shape

A bash trace + tool outputs showing 3 files created, plus a one-line gate summary like:
> "L0 complete: 287_412 chars, 542 headings, index.json valid. Ready for L1."

### Variants
- **Multi-book batch**: when ingesting a cluster (3-5 books at once), run L0 for each in sequence within the same `${PROJECT_SLUG}` directory. The `index.json` accumulates entries.

---

## L1 — Question Match (RQ Gate)

### Trigger
L0 just completed; before any deep reading.

### Required inputs
- `${SCRATCH_PATH}/${PROJECT_SLUG}/${BOOK_SLUG}-headings.md` (from L0)
- `${SCRATCH_PATH}/${PROJECT_SLUG}/index.json` (sample field useful for disambiguation)
- Research questions from config.yaml + ${VAULT_PATH}/03_Areas/research-questions/*.md
- Battlefronts from config.yaml

### Prompt body

```
You are the L1 Question Match gate. Decide whether this book deserves deep
reading, and if so, which chapters.

Inputs:
- Book slug: ${BOOK_SLUG}
- Headings file: ${SCRATCH_PATH}/${PROJECT_SLUG}/${BOOK_SLUG}-headings.md
- Sample text: from index.json
- Active research questions:
${RESEARCH_QUESTIONS_LIST}
- Battlefronts:
${BATTLEFRONTS_LIST}

For each RQ, score relevance in [0, 1]:
- Lexical match (40%): how many headings semantically map to RQ keywords
- Conceptual match (40%): does the sample text suggest the book actually
  discusses the topic at depth, not just mention
- Recency/context fit (20%): is the RQ an open thread that this book could
  close? (Check 04_Projects/ if accessible.)

Decide recommended_depth:
- ≥ 3 RQ matches across multiple chapters → "L2-full"
- 1-2 RQ matches in concentrated chapters → "L2-targeted"
- Weak RQ relevance + battlefront match → "L2-skim"
- No RQ, no battlefront match → "skip"

Always populate skip_chapters with at minimum: front matter, copyright,
acknowledgments, bibliography, index (when present in headings).

Output a JSON file at:
${SCRATCH_PATH}/${PROJECT_SLUG}/${BOOK_SLUG}-relevance.json

with schema (see references/20-l1-question-match.md §2 for full spec):
{
  "book": "${BOOK_SLUG}",
  "scanned_at": "ISO-8601",
  "rq_matches": [{rq_id, rq_text, chapters[], score, reason}, ...],
  "battlefront_matches": [...],
  "domain_matches": [...],
  "recommended_depth": "L2-full|L2-targeted|L2-skim|skip",
  "skip_chapters": [...],
  "cluster_topic": "${PROJECT_SLUG} | null",
  "depth_rationale": "one sentence"
}

Do NOT proceed to L2 if recommended_depth == "skip" unless the user
explicitly says --force-full. If skip: also write a stub at
${VAULT_PATH}/01_Raw/reading-skipped/<date>-${BOOK_SLUG}.md with reason.
```

### Expected output shape
- A valid `relevance.json` matching the schema
- Either a "Skip — wrote stub at ..." message, OR "Ready for L2 ${recommended_depth}, focus chapters: §A, §B, ..."

### Variants
- **Cluster member**: if `${PROJECT_SLUG}` already has other books, also set `cluster_topic` and flag for incremental merge.

---

## L2 — Single-Book Distillation

### Trigger
L1 is complete with `recommended_depth` in {L2-full, L2-targeted, L2-skim}.

### Required inputs
- All L0 + L1 artifacts
- The L2 template at `${VAULT_PATH}/${TEMPLATES_DIR}/L2-single-book-reading-note.md`
- Already-read books list in this cluster (for Differential Value)
- The frontmatter from existing L2 reading-notes in the same cluster (grep `cluster_topic`)

### Prompt body

```
You are about to produce an L2 single-book reading note for ${BOOK_SLUG}.

Read the relevant chapters in ${SCRATCH_PATH}/${PROJECT_SLUG}/${BOOK_SLUG}.txt
(skip chapters listed in relevance.json's skip_chapters). For L2-targeted,
focus only on chapters listed in relevance.json's rq_matches[].chapters.

Use the L2 template at ${VAULT_PATH}/${TEMPLATES_DIR}/L2-single-book-reading-note.md.

Fill all 9 mandatory sections in order:
1. Reader Problem Brief — RQ-driven reader intent
2. Whole-Book Thesis — ONE SENTENCE, ≤ 50 chars (Chinese) or 30 words (English)
3. Argument Spine — 3-7 numbered propositions (claims, not chapter titles)
4. Reusable Frameworks — H3-named precise concepts, 4-8 frameworks ideal,
   NOT chapter titles. These will become L3 concept names; precision matters.
5. Citations — every framework gets a row with §section / line anchor
6. Differential Value — comparative vs already-read cluster books.
   FORBIDDEN: "本书内容丰富/案例详实/经典必读" or equivalent abstract praise.
   If first in cluster: write "baseline" + list frameworks setting the bar.
7. Boundaries / Critique — author bias, time-sensitivity, scope limits
8. Useful Skill Contributions — which existing skills to merge into,
   which new skills this book makes a candidate for
9. Distillation Recommendation — pick one or more explicit actions:
   - archive_only
   - extract_new_concept: [name, name]
   - merge_into_concept: [existing-slug]
   - extract_new_skill: <slug>
   - merge_into_skill: <slug>

Frontmatter requirements:
- type: reading-note
- reading_depth: L2
- reading_depth_actual: L2-full | L2-targeted | L2-skim (from L1)
- source_book: ${BOOK_SLUG}
- rq_matches: [array from L1]
- differential_value_filled: true (or false with reason)
- citations_resolved: true OR false + citations_pending_l0: true
- concepts_to_promote: [array — these become L3 page filenames]
  CRITICAL: must be ABSTRACT FRAMEWORKS, never person/tool/product names.
- domain: <one canonical domain from config.yaml, not "general_learning">

Write the file to:
${VAULT_PATH}/${PATHS_L2_READING_NOTES}/${DATE}-${BOOK_SLUG}-L2.md

After writing, run the quality gates in references/80-quality-gates.md §L2.
Report which gates pass.
```

### Expected output shape
- One Markdown file ~5-8 KB
- frontmatter fully populated with canonical domain
- 9 sections all non-empty
- End-of-run line: "L2 complete for ${BOOK_SLUG}: 5 frameworks, all citations §-anchored, differential value filled. concepts_to_promote: [...]. Distillation Rec: ..."

### Variants
- **L2-targeted**: section 5 (Citations) header notes "targeted read, chapters ..."; section 4 has fewer frameworks (only from read chapters); section 7 explicitly notes unread chapters.
- **L2-skim**: section 4 has 1-2 frameworks max; section 6 says "skim — comparative depth not pursued"; `concepts_to_promote` typically empty.

---

## L3 — Concept Aggregation

### Trigger
L2's `Distillation Recommendation` contains `extract_new_concept` or `merge_into_concept`.

### Required inputs
- L2 reading-note (just produced)
- Result of uniqueness grep on `${VAULT_PATH}/${PATHS_L3_CONCEPTS}/`

### Prompt body

```
You are about to handle the L2 concepts_to_promote list. For each concept:

Step 1 — Uniqueness grep
Run a case-insensitive grep across ${VAULT_PATH}/${PATHS_L3_CONCEPTS}/ for:
- The concept name verbatim
- Likely Chinese/English aliases (use translation + common synonyms)
- Filename fuzzy match (find -iname "*<keyword>*")

Step 2 — Decide action
- If any existing page matches (even partially with same idea):
  → merge_into_concept (Step 4)
- If no match:
  → extract_new_concept (Step 3)
- If unclear (might be same concept under different name):
  Show Noah the candidate match and ask before proceeding.

Step 3 — extract_new_concept
Use template ${VAULT_PATH}/${TEMPLATES_DIR}/L3-wiki-concept-multi-source.md.
Path: ${VAULT_PATH}/${PATHS_L3_CONCEPTS}/<Concept Name>.md

Fill all mandatory sections (see references/40-l3-concept-aggregation.md):
- §0 One-sentence definition (≤ 30 chars)
- §1 Convergence — even single-source, frame as "currently sole source asserts ..."
- §2 Divergence — MANDATORY even for single-source.
  Single-source placeholder format: "Known trade-off dimensions: ...; Awaiting source: ..."
- §3 My Synthesis — the REASON the page exists.
  If you (the agent) cannot produce Noah-quality Synthesis, leave it explicit:
  status: draft + "(pending Noah review)" annotation. Do NOT ship status:active with empty Synthesis.
- §4 Operational Form — numbered steps, not prose
- §5 Triggers — keywords + scenarios (cross-domain trigger words important!)
- §6 Source Detail — expand each source's take into 4 sub-points
  (Take / Verbatim quote / Unique angle / Limits)
- §7 Related Concepts — bidirectional links (open the linked pages and add reverse link)
- §8 Skills That Use This Concept — start empty, populated by L4

Frontmatter:
- type: wiki-concept
- concept: <precise name, prefer English if originated in English literature>
- aliases: [Chinese synonyms, English synonyms — be aggressive, every miss is a future fork]
- sources: [{book, section, take} from L2]
- used_by_skills: []
- related_concepts: [Obsidian wiki-links]
- status: draft (until Synthesis reviewed) | active

Step 4 — merge_into_concept
Open the existing L3 page. Make four edits:
1. Frontmatter `sources[]` — append new entry
2. Tag the contribution: SUPPORTS / REFINES / CONTRADICTS / NEW (sub-aspect)
   - See references/70-new-book-merger.md §3 for full taxonomy
3. Update relevant section per the tag:
   - SUPPORTS → append "(also: <new-book>)" to existing Convergence
   - REFINES → add sub-bullet to Convergence + Source Detail entry
   - CONTRADICTS → add row to Divergence table + flag Synthesis for Noah
   - NEW sub-aspect → add Source Detail entry
4. Update §9 Distillation History — append row

Critical: Do NOT silently overwrite Noah's Synthesis. CONTRADICTS triggers
a `status: pending_review` flag with a draft updated Synthesis attached.

Output: For each concept, one of:
- "Created new L3: ${VAULT_PATH}/${PATHS_L3_CONCEPTS}/<name>.md (status: draft, Noah review needed for §3 Synthesis)"
- "Merged into existing: ${path} (tag: <SUPPORTS|REFINES|CONTRADICTS|NEW>)"
- "Held — uncertain duplicate, awaiting Noah's call: candidate <existing> vs new <name>"
```

### Expected output shape
- N new/updated L3 pages
- Bidirectional links done
- End-of-run line: "L3 actions: created [...], merged into [...] (tags: ...)"

### Variants
- **Multi-source merge in one run** (e.g., new book joining cluster with multiple existing concepts): process SUPPORTS/REFINES first (low risk), CONTRADICTS last (Noah review).

---

## L3.5 — Cross-Book Synthesis

### Trigger
A cluster has accumulated ≥ 2 books and ≥ 3 L3 concepts AND no L3.5 page yet, OR a new book joins an existing L3.5 cluster.

### Required inputs
- All L2 reading-notes in the cluster
- All L3 concepts derived from the cluster
- The L3.5 template

### Prompt body (for initial creation)

```
You are about to create a cross-book topic-map for the cluster ${TOPIC}.

Cluster members:
${LIST_OF_BOOKS_WITH_L2_PATHS}

Derived concepts so far:
${LIST_OF_L3_CONCEPTS}

Use template ${VAULT_PATH}/${TEMPLATES_DIR}/L3.5-cross-book-synthesis.md.
Output path: ${VAULT_PATH}/${PATHS_L3_5_CROSS_BOOK}/${TOPIC}-cross-book-synthesis.md

Fill all 12 sections. Critical sections:

§1 Cross-Book Thesis — one sentence, the cluster's combined claim. Not
"this cluster covers X" but "X books collectively argue that Y, with
divergence on Z".

§2 Source Authority Matrix — for each major sub-topic:
| Sub-topic | Primary | Secondary | Tertiary | Note |
Future agents query this table to find "who treats X best". Sub-topics
emerge from the union of all L3 concepts; group by theme.

§4 Divergences & Trade-offs — MANDATORY ≥ 1 row.
FLATTENING IS FORBIDDEN. Even if 2 books seem to agree, find at least one
real trade-off (severity, applicable stage, scope, methodology). If you
genuinely cannot find one, the cluster either has too few books or the
books are too redundant — note this honestly.

§5 Integrated Architecture — multi-book methodology assembled. Each module
links to the corresponding L3 concept.

§6 Concept Index — every L3 concept derived from this cluster, with
Synthesis strength (high/medium/low).

§7 Skill Index — link to ${PATHS_L4_SKILL_POINTERS}/<slug>.md pointers,
NOT the codex skill body path.

§9 New-Book Integration Protocol — define entry criteria + 5-tag taxonomy
+ skill upgrade triggers.

§12 Boundaries — what this cluster does NOT cover. Critical to prevent
misuse by future agents.

After creating, update §6 of each L3 concept's `related_concepts` to
reference this L3.5 page.
```

### Expected output shape
- One L3.5 page ~6-10 KB
- Authority Matrix with ≥ 4 rows
- Divergences with ≥ 1 row
- All Concept Index entries forward-linked to L3 pages

### Variants
- **Update (new book joining)**: instead of creating, edit existing L3.5:
  - Append row to §8 Books table
  - Update §2 Authority Matrix if new book is now primary for some sub-topic
  - Add row to §4 Divergences if CONTRADICTS happened in L3 step
  - Always append row to §10 Integration History
  - See references/70-new-book-merger.md §4

---

## L4 — Method / Skill Distillation

### Trigger
- A cluster's frameworks have been called in ≥ 3 distinct project contexts, OR
- Noah explicitly requests skill extraction, OR
- L2's `Distillation Recommendation` is `extract_new_skill`

### Required inputs
- L3.5 cross-book synthesis (the source of truth for the skill's modules)
- All L3 concepts the skill will reference

### Prompt body

```
You are about to distill cluster ${TOPIC} into an L4 skill.

This creates TWO files. Both must exist before you mark this complete:

1. Skill body (the actual skill):
   ${CODEX_SKILLS_PATH}/<slug>/SKILL.md + references/<files>.md

2. Pointer card (Obsidian-side visibility for the skill):
   ${VAULT_PATH}/${PATHS_L4_SKILL_POINTERS}/<slug>.md
   Use template ${VAULT_PATH}/${TEMPLATES_DIR}/L4-skill-pointer.md

Step 1 — Pick slug
- lowercase, hyphen-separated, ≤ 30 chars
- Names a CAPABILITY, not a topic
- Disambiguate: list existing ${CODEX_SKILLS_PATH}/ first

Step 2 — Skill body
SKILL.md frontmatter:
---
name: <slug>
version: 1.0.0
description: <one paragraph: what triggers this skill, what tasks it handles,
              what is OUT of scope. Include both English and Chinese keywords.>
---

Operating Contract: 8-12 must/never rules, derived from L3.5 §4 Divergences
+ §9 Integration Protocol disciplines.

References (in references/):
- workflow.md — step-by-step from input to output
- <module-N>.md — one per major capability module (mirror L3.5 §5)
- source-books.md — provenance, link to L2 reading-notes
- self-test.md — verify skill behavior

Step 3 — Pointer card
Use ${VAULT_PATH}/${TEMPLATES_DIR}/L4-skill-pointer.md.
Frontmatter:
- type: method
- skill_kind: codex-skill-pointer
- codex_skill_path: "${CODEX_SKILLS_PATH}/<slug>/SKILL.md"
- codex_skill_slug: <slug>
- source_concepts: [Obsidian wiki-links to L3 pages]
- source_books_topic: "${TOPIC}"
- source_l3_5_synthesis: "[[${PATHS_L3_5_CROSS_BOOK}/${TOPIC}-cross-book-synthesis]]"
- triggers: [keywords + scenario phrases]

The pointer card body is ≤ 150 lines. DO NOT copy SKILL.md content into the
pointer — that's the most common L4 anti-pattern. The pointer is an entry,
not a mirror.

Step 4 — Bidirectional link updates
For every concept in source_concepts:
  Open ${VAULT_PATH}/${PATHS_L3_CONCEPTS}/<concept>.md
  Update frontmatter used_by_skills: + <slug>

Step 5 — L3.5 Skill Index
Open the cluster's L3.5 page, update §7 Skill Index with a new row.

Step 6 — Run quality gates (see references/80-quality-gates.md §L4)
- Both products exist
- Pointer ≤ 150 lines
- codex_skill_path is a real file
- All source_concepts have this skill back-linked

End-of-run summary should list both file paths and quality-gate status.
```

### Expected output shape
- Two files created
- All bidirectional links in place
- "L4 complete: skill body at ${CODEX_SKILLS_PATH}/<slug>/, pointer at ${VAULT_PATH}/.../, N L3 pages back-linked."

---

## Cross-cutting prompts

### Uniqueness grep (called by L3, L4)

```
Before creating any new concept page or skill, grep for existing matches:

For concept candidate "${CONCEPT_NAME}" (with aliases ${ALIASES_LIST}):
  Run case-insensitive search on:
  - frontmatter `concept:` field across ${VAULT_PATH}/${PATHS_L3_CONCEPTS}/
  - frontmatter `aliases:` field
  - filenames

If any match found: report to Noah, propose merge, halt creation.
If no match: proceed with creation.

For skill slug candidate "${SLUG}":
  List ${CODEX_SKILLS_PATH}/ — if matched, propose merge_into_skill instead.
```

### End-of-run summary (called at every layer's completion)

```
Report in this format (mirror the format in references/00-pipeline-overview.md §4):

Reading pipeline ${ACTION} for ${BOOK_OR_TOPIC}

L2 reading-note ${CREATED|UPDATED}: <path>
RQ matches:      <list>
Depth:           <L2-full|targeted|skim>
Citations:       <N/M resolved (M = total frameworks)>
Differential value: <baseline | compared against <books>>

L3 actions:
  Created: <list of paths with status>
  Merged: <list of paths with merge tag>

L3.5 actions:
  Created/Updated: <path>
  Authority Matrix changes: <summary>
  Divergences added: <N rows>

L4 actions:
  Skill ${CREATED|UPDATED}: <slug>, body at <path>, pointer at <path>

Open decisions requiring Noah:
  - <concept page with empty Synthesis pending review>
  - <CONTRADICTS conflict, Synthesis rewrite proposed>
  - <unclear duplicate, Noah's call needed>

Index updates: reading-index ✓, agent-routing-index <updated|n/a>
```
