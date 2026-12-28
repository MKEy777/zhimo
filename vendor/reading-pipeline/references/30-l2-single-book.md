# 30 — L2 Single-Book Distillation

Turn one book's content into a durable reading-note that feeds L3 / L4. The hardest layer to do well because most of the work is in **what NOT to include**.

## 1. Template & Location

- **Template**: `${VAULT_PATH}/${PATHS.TEMPLATES}/深度阅读分析模板.md`
- **Output location**: `${VAULT_PATH}/${PATHS.L2_READING_NOTES}/<YYYY-MM-DD>-<slug>.md`
- **Frontmatter**: `type: reading-note`, `reading_depth: L2`

The template has 12 numbered sections — sections 1-9 are mandatory, 10-12 are operational metadata.

## 2. The 9 Mandatory Sections

### Section 1 — Reader Problem Brief

This is the **filter** for the rest of the note. If you skip this, the L2 becomes a generic summary.

Required sub-fields:
- Reader / role (who is reading, in what role)
- Reading goal (what changes after reading)
- Core question (the question the book should answer)
- Desired output (a skill? a concept? a memo? a decision?)
- Success criterion (how do we know the read was worthwhile?)
- RQ matches (copy from L1's relevance.json)

If you can't fill this — stop and ask Noah. Don't fabricate the Reader's intent.

### Section 2 — Whole-Book Thesis

One sentence, ≤ 50 chars (Chinese) or ≤ 30 words (English). The author's central claim. If you can't compress to one sentence, you haven't understood the book.

Bad: "本书讨论了私募股权投资中的各种尽职调查方法,涵盖财务、法律、业务等多个维度。"
Good: "尽调的本质是把信息不对称转化为可定价的风险,最终输出可执行的交易动作。"

### Section 3 — Argument Spine

3-7 numbered propositions that, in order, form the author's argument. Each is a **claim**, not a chapter title.

Bad: "1. 第一章 投资方法论; 2. 第二章 思考框架; ..."
Good: "1. 投资的根本约束是能力圈而非机会数量; 2. PE 价差来自买点,不是卖点; 3. 风险首要,致败投资比未投资更危险; ..."

### Section 4 — Reusable Frameworks

The **source for L3 concept extraction**. Each framework gets its own H3 heading. The H3 must be the precise concept name — this becomes the L3 page filename.

Naming rules:
- Use the most precise term, even if it's English (`Evidence Matrix`, not `证据汇总`)
- Use the term the author uses if they coined it; use a stable industry term if multiple authors converge
- Never use chapter titles or section numbers as framework names (`第二章` is not a framework)

For each H3, include:
- Elements / dimensions (the framework's components)
- Operational form (how to apply it as steps)
- Applicable scenarios
- Citation (see Section 5)

Aim for 4-8 frameworks per book. Fewer than 3 → the book may not deserve L2. More than 10 → you are over-extracting; some are not "reusable" but rather one-off examples.

### Section 5 — Citations

Every framework in Section 4 must have a citation here. Format:

| Framework / Claim | Source location | Verbatim quote (≤ 100 chars) |
| --- | --- | --- |
| Evidence Matrix | §第十一章 第3节 (line 4582 in headings.md) | "尽调报告必须围绕投资决策写作,覆盖行业、业务、财务、技术、法律..." |

Locating sources:
- Use `<slug>-headings.md` to find the chapter
- For long chapters, include the sub-section
- Quote ≤ 100 chars — enough to identify the passage, not enough to paraphrase

**Frontmatter gate**: do not set `citations_resolved: true` unless every Section 4 framework has a row here with a non-empty quote.

### Section 6 — Differential Value

The single most overlooked section. **This is what makes the L2 a knowledge asset rather than a summary.**

Required structure:
1. List of **already-read books** in the same domain (check `01_Raw/OpenClaw编译记录/` or `02_Wiki/书籍深度编译/`)
2. **Unique contributions** of this book — each must be comparative:
   - "Compared to <book X>, this book's <framework> is more <axis>"
   - Axes: more systematic / more operational / fresher cases / more rigorous / more accessible / specific to <industry>
3. **Relative weaknesses**:
   - Where another book in the cluster covers the same topic better
   - Areas where this book is dated or biased

Edge case: if this is the **first book** Noah has read on the topic, write `baseline` and list the frameworks where this book sets the bar that future books will be measured against.

Forbidden phrases:
- "本书内容丰富"
- "本书很经典"
- "案例详实"
- "理论与实践结合"

These are aesthetic judgments, not differential value.

### Section 7 — Boundaries / Critique

Where the book breaks. Required sub-fields:
- Not applicable to: (scenarios / domains where this book misleads)
- Author bias: (the perspective that's not neutral)
- Needs cross-verification: (claims that should be checked against other sources)
- Data / case time sensitivity: (how dated the empirical content is)

A book with no boundaries means Noah hasn't critically read it. If you genuinely can't find any, write "目前未发现明显边界,待进一步对照后修订" rather than leaving blank.

### Section 8 — Useful Skill Contributions

Which existing Codex skill can absorb this book's frameworks? Which new skill might it justify?

Use `02_Wiki/书籍深度编译/01_book2skill合并建议.md` as the decision rubric:
- Frameworks frequently invoked + no existing skill covers → candidate for new skill
- Otherwise → merge into existing skill's references

Output shape:

```
现存 skill 可补强:
  - private-equity-investment-dd: 把本书 §第十一章 的尽调报告骨架补到 references/report-structure.md
  - annual-report-red-flag-auditor: 把 §第二章 财务红旗补到 references/red-flag-playbook.md

可能触发新 skill:
  - <slug>: 若该框架在 ≥ 2 本书或 ≥ 2 场景中被复用 → 候选新 skill
```

### Section 9 — Distillation Recommendation

The **action** that drives the rest of the pipeline. Pick one or more:

- [ ] `archive_only` — stop at L2. Use only if the book is reference material with no abstractable frameworks. (Rare — if it's truly archive-only, why was it L2-worth in the first place?)
- [ ] `extract_new_concept: [concept1, concept2]` — promote N frameworks to L3 as new wiki-concept pages
- [ ] `merge_into_concept: [existing-slug]` — add this book as a new source on an existing L3 concept
- [ ] `extract_new_skill: <slug>` — start a new Codex skill
- [ ] `merge_into_skill: <slug>` — add this book's contribution to an existing skill's references

Each pick gets a reason (1-2 sentences).

## 3. Frontmatter Contract

```yaml
---
type: reading-note
reading_depth: L2
status: processing  # → done after lint passes
stage: arrange
domain: <canonical-domain>  # from knowledge-classification-schema.md
source_book: "<slug>"
source_path: "${HOME}/Downloads/<source-filename>"
source_url:
author: "<author-name>"
created: "YYYY-MM-DD"
updated: "YYYY-MM-DD"
openclaw_path:
rq_matches: ["RQ1-...", "RQ3-..."]
differential_value_filled: true | false
citations_resolved: true | false
concepts_to_promote: ["Evidence Matrix", "P0/P1/P2 Red-Flag Gating"]
skill_target: "<slug>" | null
next_action:
tags:
  - type/reading
  - reading_depth/L2
  - status/processing
  - stage/arrange
schema_ref: "_meta/reading-pipeline-schema.md#3-五层管道详细-spec"
---
```

`concepts_to_promote` is consumed by Section 9 — the names there become the L3 page filenames. **Do not put person names, tool names, product names here.** The L0 PE DD reading shows the failure mode: `["执行", "Noah", "CIM", "Codex", "OpenClaw", "Obsidian", "SKILL"]` is wrong on every entry.

## 4. Quality Gates (L2)

Before setting `status: done`:

- [ ] All 9 mandatory sections have non-placeholder content
- [ ] `citations_resolved: true` iff Section 5 table has rows for every Section 4 framework
- [ ] `differential_value_filled: true` iff Section 6 either compares to ≥ 1 prior book OR marks `baseline` with frameworks listed
- [ ] `concepts_to_promote` contains no named entities (people, tools, products)
- [ ] `domain` is a canonical-domain value (not `general_learning` once the read is done — pick the most precise one)
- [ ] Section 9 picks at least one action (not all checkboxes empty)
- [ ] H3 framework names in Section 4 match `concepts_to_promote` exactly (no drift)

## 5. L2 Failure Modes (don't do these)

- **Treating L2 as a summary**: writing "本书第一部分介绍了 X, 第二部分讨论了 Y..." Stop. L2 is about extracting *reusable* content.
- **Section 6 cop-out**: writing "尚未读其他同主题书" when actually 3 already-read books cover the same domain. Check `01_Raw/OpenClaw编译记录/` first.
- **H3 framework names too generic**: `### 框架一`, `### 第一个方法`. These can't become L3 page names. Force precise naming.
- **Citations as page numbers only**: "p. 142" with no anchor. Use `§章节 + line in headings.md` so the citation survives book editions.
- **Distillation Recommendation all empty**: a reading-note without a next action is dead weight. Pick at least `archive_only` with a reason.

## 6. L2-targeted Mode (partial book)

If L1 set `recommended_depth: L2-targeted`, only some chapters get read. The L2 reading-note:
- Mentions in Section 1 that this is a targeted read
- Lists the chapters actually read in Section 5 (Citations) header
- Section 4 frameworks only come from read chapters
- Section 6 (Differential Value) still required
- Section 7 (Boundaries) explicitly notes "未读章节: §X, §Y — 可能含未捕获 framework"

## 7. L2-skim Mode (basic info only)

If L1 set `recommended_depth: L2-skim`:
- Section 1, 2, 3 required
- Section 4: limit to 1-2 frameworks (the most prominent ones)
- Section 5: still required for those 1-2
- Section 6: write "skim — comparative depth not pursued"
- Section 7-9: required but can be terse
- `concepts_to_promote` typically empty or 1-item

L2-skim is a placeholder so future agents know the book was seen but not absorbed. If the book gets re-read at full depth later, upgrade in place.

## 8. After L2 Completes

The Distillation Recommendation drives:
- `extract_new_concept` / `merge_into_concept` → `40-l3-concept-aggregation.md`
- L3.5 cluster update (if applicable) → `50-l3-5-cross-book-synthesis.md`
- `extract_new_skill` / `merge_into_skill` → `60-l4-skill-distillation.md`

Update `_meta/reading-index.md` with a new row pointing to this L2 reading-note.

## 9. Reference Quality Bar

A high-quality L2 reading-note can be skimmed in ~3 minutes by Noah 6 months later and he can:
- Recall the book's thesis
- Recall what's unique about it vs. neighbors
- Find the precise chapter for any framework via citations
- Know what action it triggered (new concept page? skill update? archive?)

If reading the note 6 months later requires Noah to re-open the original book to remember anything, the L2 has failed.
