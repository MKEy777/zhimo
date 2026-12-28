# 80 — Quality Gates & Quarterly Re-Distillation

Lint rules per layer + the seasonal maintenance routine that keeps the knowledge base from drifting.

## 1. Per-Layer Lint Rules (Hard Gates)

Each layer's products are checked before being marked `status: done`. Failure = pipeline does not progress.

### L0 — Raw Extract

| Gate | Check |
| --- | --- |
| chars threshold | `<slug>.txt` chars > 50_000 (book) or > 5_000 (article) |
| headings count | `<slug>-headings.md` lines ≥ chapter count |
| index.json validity | parses as JSON, contains entry with all 5 fields |
| sample non-error | sample field contains source text, not error / metadata |
| path correctness | source path in index.json is an absolute path that exists |

### L1 — Question Match

| Gate | Check |
| --- | --- |
| relevance.json validity | parses as JSON |
| rq_matches or battlefront_matches non-empty | OR `recommended_depth: skip` is set |
| skip_chapters populated | at minimum: 前言, 版权, 致谢, 参考文献 (if present in headings) |
| depth_rationale present | one-sentence explanation of decision |
| cluster_topic accurate | if set, the matched cluster exists in `02_Wiki/书籍深度编译/` |

### L2 — Single-Book Distillation

| Gate | Check |
| --- | --- |
| 9 mandatory sections | all non-placeholder content |
| citations_resolved consistency | `frontmatter.citations_resolved == true` iff §5 Citations table is populated for every §4 framework |
| differential_value_filled | §6 either compares to ≥ 1 prior book OR marks baseline with frameworks |
| concepts_to_promote integrity | no named entities (persons, tools, products) |
| domain canonical | one of canonical domains, not `general_learning` (post-read) |
| Distillation Recommendation set | §9 has at least one action picked |
| H3 framework names match concepts_to_promote | exactly, no drift between §4 and frontmatter |

### L3 — Concept Aggregation

| Gate | Check |
| --- | --- |
| Synthesis non-empty | §4 contains Noah's judgment, or page is `status: draft` |
| Divergence exists | §3 has content (placeholder acceptable for single-source) |
| Operational Form concrete | §5 has numbered steps, not prose |
| Triggers populated | §6 has keywords + ≥ 1 scenario description |
| Aliases comprehensive | frontmatter `aliases` includes both Chinese and English variants |
| Bidirectional links | every outgoing `[[concept]]` has a return link in target page |
| Uniqueness verified | grep on `concept` + `aliases` returned no prior match (or merge was performed) |

### L3.5 — Cross-Book Synthesis

| Gate | Check |
| --- | --- |
| Divergences non-empty | §4 has ≥ 1 row (no flattening allowed) |
| Authority Matrix complete | §2 covers every major sub-topic |
| Concept Index backlinks | every L3 page in §6 references this L3.5 page |
| Skill Index pointer-only | §7 links to `02_Wiki/方法与流程/` pointers, not Codex paths |
| Books table complete | §8 has all L2 reading-note backlinks |
| Integration Protocol present | §9 is not a placeholder |

### L4 — Method / Skill

| Gate | Check |
| --- | --- |
| Two products exist | `${CODEX_SKILLS_PATH}/<slug>/SKILL.md` AND `02_Wiki/方法与流程/<slug>.md` |
| Pointer ≤ 150 lines | forces no content copying |
| codex_skill_path validity | the file at `codex_skill_path` exists |
| source_concepts back-linked | every L3 page in `source_concepts` has this skill in `used_by_skills` |
| L3.5 §7 updated | if cluster-derived, Skill Index references this skill |
| SKILL.md description specificity | reads as a precise trigger description, not vague capability claim |

## 2. Lint Implementation (current state)

Lint is currently **manual / LLM-judgment**. A future `${CODEX_SKILLS_PATH}/reading-pipeline/scripts/lint.py` will mechanize checks. Until then, the agent running this skill performs the checks at end-of-run as part of self-verification.

Planned automation order (when scripts get written):

1. JSON validity for index.json + relevance.json (deterministic)
2. Frontmatter parse + required-field check (deterministic)
3. Path-existence checks for codex_skill_path, backlinks (deterministic)
4. Section-presence checks (parse Markdown headings, deterministic)
5. Bidirectional-link consistency (deterministic, vault-wide grep)
6. Synthesis non-empty heuristic (LLM judgment — "is this Noah-style synthesis or filler?")
7. Differential Value substance heuristic (LLM judgment — "is this comparative or aesthetic?")

## 3. Quarterly Re-Distillation

The pipeline does NOT stop after a book is ingested. Knowledge drifts because:

- New books add sources that change the consensus on an L3 concept — but Synthesis isn't always rewritten in real-time
- L3.5 Authority Matrix gets stale when a new book becomes the primary on a sub-topic
- L4 skill references accumulate but don't get pruned
- Outdated quotes / page numbers in Citations (book editions update)

Once per quarter (Hermes cron or manual `/loop` trigger), run the routine.

### 3.1 Routine

```
Step 1 — Inventory
  • List all L2 reading-notes created in the past 90 days
  • List all L3 concept pages with sources changed in the past 90 days
  • List all L3.5 topic-maps with Integration History additions in the past 90 days

Step 2 — Drift detection
  For each L3 concept page with sources ≥ 3:
    • Does §4 Synthesis still reflect all sources?
    • Are any §3 Divergences unresolved (no Synthesis update)?
  For each L3.5 topic-map:
    • Does §2 Authority Matrix still reflect the latest primary sources?
    • Are §4 Divergences current?

Step 3 — Re-write
  • Regenerate Synthesis for L3 pages flagged in Step 2
  • Update Authority Matrix for L3.5 pages flagged
  • Mark each rewrite in §10 Integration History (L3.5) or Distillation History (L3)

Step 4 — Skill consistency
  For each L4 skill referenced by re-written concepts:
    • Confirm SKILL.md and references/ still align with the updated concept
    • Update skill references if needed
    • Bump pointer card `last_skill_sync`

Step 5 — Index refresh
  • Regenerate _meta/reading-index.md (deterministic from frontmatter)
  • Regenerate _meta/agent-routing-index.md (deterministic)
  • Run governance script: ${VAULT_PATH}/${PATHS.SCHEMA}/scripts/run_obsidian_weekly_governance.py

Step 6 — Log
  • Append entry to _meta/knowledge-change-log.md summarizing the quarter's drift fixes
```

### 3.2 Frequency triggers

Quarterly is the default. Force a re-distillation early if:
- A single concept page accumulates ≥ 2 new sources within a 30-day window
- A book gets a major revised edition (the original L2 may be obsolete)
- Noah explicitly requests "audit the [topic] knowledge"

### 3.3 What NOT to do during re-distillation

- Don't re-extract L0 / L1 / L2 for books that haven't changed (waste of effort)
- Don't silently overwrite Synthesis without logging — Synthesis change is significant, log to knowledge-change-log
- Don't merge concept pages because they "look similar" — only merge if `aliases` overlap and the concepts are genuinely identical

## 4. Drift Audits (lightweight, monthly)

Between quarterly re-distillations, run a faster audit:

| Audit | What to check |
| --- | --- |
| Bidirectional-link integrity | every `[[X]]` in a wiki-concept has a reverse link in X |
| Skill pointer freshness | `last_skill_sync` < 60 days for active skills |
| L2 stuck in processing | reading-notes with `status: processing` for > 14 days — bump or close |
| L3 stuck in draft | concept pages with `status: draft` for > 30 days — Synthesis needed or remove |
| Concept duplicate detection | `concept:` + `aliases:` grep across vault, flag fuzzy matches |
| Orphan concepts | L3 pages with `used_by_skills: []` AND `related_concepts: []` — either link or archive |

A lightweight drift audit can be a 30-min task; the quarterly re-distillation is hours.

## 5. Failure Logging

When a lint fails:
- Do NOT mark the artifact `status: done`
- Write the specific failure to the L2/L3/L3.5/L4 artifact's own §X — Open Decisions or §X — Pending section
- Surface in the end-of-run summary to Noah

When drift is detected during re-distillation:
- Log to `_meta/knowledge-change-log.md` with: date, artifact affected, drift type, action taken
- If Synthesis was rewritten, save the old Synthesis to an archived note (`_meta/synthesis-history/<concept>-<date>.md`) for retrospective review

## 6. Pipeline Health Metrics

Track quarterly:

- L2 reading-notes created (count, by domain)
- L3 concept pages created vs merged (the ratio matters — too many created = forking; too many merged = under-extracting)
- L3.5 clusters formed
- L4 skills created vs merged (similar discipline)
- Average sources per L3 concept page (rising = good complexity; flat = under-merging)
- Concepts with empty Synthesis (drift indicator — should be near zero)
- Half-built bidirectional links (vault rot indicator)

These metrics live in `06_Dashboards/` Dataview controls (existing infrastructure).

## 7. When the Quarterly Routine Hasn't Run

If the routine has been skipped for > 1 quarter:
- Expect Synthesis drift on any concept with ≥ 3 sources
- Expect L4 skill references to be partially stale
- Treat the next routine as a "double pass" — be more aggressive in flagging

## 8. Reference: PE DD Cluster — Quarterly Outlook

For the existing 5-book PE DD cluster, the first quarterly re-distillation will need to:

1. Migrate `_scratch/private-equity-dd-books/analysis/cross-book-synthesis-private-equity-dd-skill.md` to `02_Wiki/书籍深度编译/投资尽职调查-cross-book-synthesis.md` (the proper L3.5 location)
2. Extract 8-10 L3 wiki-concept pages from the existing scratch artifacts (Phase 4.2 of this rollout — should be done before the first quarterly cycle)
3. Create the `private-equity-investment-dd` pointer card at `02_Wiki/方法与流程/` (Phase 4.1 of this rollout)
4. After above is done, the cluster is in steady state and can be quarterly-re-distilled like any other

Tracking these as Phase 4 tasks in the rollout plan, not as quarterly drift.
