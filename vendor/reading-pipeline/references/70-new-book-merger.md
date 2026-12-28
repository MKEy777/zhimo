# 70 — New-Book Merger Protocol

When a new book joins an **existing cluster** (a L3.5 topic-map already exists for the topic), the pipeline runs in **incremental mode** — not a full re-extraction.

This is what makes the knowledge base compound rather than reset.

## 1. When This Reference Applies

Use this flow when:
- The new book's L1 relevance.json sets `cluster_topic: "<existing>"` matching a known L3.5 topic-map
- Noah explicitly says "add this book to the <topic> cluster"
- Cross-book grep shows ≥ 2 existing L3 concept pages would receive new sources from this book

If the book doesn't match an existing cluster → it's a fresh ingest, use `00-pipeline-overview.md` Step 3 flow instead. May result in a new L3.5 later.

## 2. The Incremental Flow

```
New book arrives
   │
   ▼
L0 Extract (same as fresh)  →  L1 Question Match  →  detects cluster_topic match
                                         │
                                         ▼
                  Load existing L3.5: 02_Wiki/书籍深度编译/<topic>-cross-book-synthesis.md
                  Read §6 Concept Index, §7 Skill Index, §9 Integration Protocol
                                         │
                                         ▼
                  L2 Single-Book Distillation
                  (same template, but Differential Value §6
                   now compares against the WHOLE cluster, not just one book)
                                         │
                                         ▼
                  For each concept_to_promote in L2:
                    │
                    ▼
                  Classify with SUPPORTS / REFINES / CONTRADICTS / NEW (sub-aspect) / NEW (concept)
                                         │
                  ┌──────────────────────┼──────────────────────┐
                  ▼                      ▼                      ▼
              SUPPORTS / REFINES    CONTRADICTS              NEW (sub-aspect / concept)
                  │                      │                      │
                  ▼                      ▼                      ▼
              Update Convergence    Add row to §3 Divergence  Create new L3 (if NEW concept)
              + add source          + flag Synthesis for     or add Source Detail
                                    Noah review              (if NEW sub-aspect)
                  │                      │                      │
                  └──────────────────────┼──────────────────────┘
                                         ▼
                  Update L3.5:
                    §2 Authority Matrix (if new primary source)
                    §3 Shared Principles (if SUPPORTS adds book to existing principle)
                    §4 Divergences (if CONTRADICTS)
                    §6 Concept Index (if NEW concept)
                    §8 Books table (always — add new row)
                    §10 Integration History (always — add row)
                                         │
                                         ▼
                  L4 skill update decision (if applicable):
                    - Framework now in ≥ 2 books → add to skill references
                    - Framework contradicts skill's current logic → Synthesis rewrite + SOP update
```

## 3. The Five Merge Tags

Every contribution from the new book gets exactly one tag per concept it touches.

### SUPPORTS

The new source confirms an existing claim — no new content, just extra weight.

**Action on L3 concept page**:
- Append source entry to `sources[]` frontmatter
- In §1 Convergence, modify the relevant bullet: original wording + `(also: <new-book>)`
- Do not change §4 Synthesis (Noah's existing stance is unchallenged)

**Action on L3.5 topic-map**:
- Append `(also: <new-book>)` to the relevant §3 Shared Principle entry
- If the new book is now the most authoritative for this sub-topic, update §2 Authority Matrix

### REFINES

The new source agrees with the existing claim but adds a dimension, case, or nuance.

**Action on L3 concept page**:
- Append source entry to `sources[]`
- Add a sub-bullet to §1 Convergence with the new dimension / case
- In §7 Source Detail, add a full entry for the new book
- §4 Synthesis: review whether the new dimension changes Noah's stance. If yes → flag to Noah. If no → no change.

**Action on L3.5 topic-map**:
- §6 Concept Index: bump "Synthesis 强度" (e.g. medium → high) if the new source pushed it
- §2 Authority Matrix: consider promoting this book if it's now the deepest treatment

### CONTRADICTS

The new source disagrees with an existing claim.

**Action on L3 concept page**:
- Append source entry to `sources[]`
- Add a row to §3 Divergence table:

  | 维度 | Source A 主张 | Source B 主张 (new) | 张力 |

- In §7 Source Detail, add full entry for the new book
- **§4 Synthesis: flag to Noah for rewrite**. Don't silently update Noah's prior judgment. Provide a draft of the conflict and a proposed updated Synthesis, but mark `status: pending_review` until Noah approves.

**Action on L3.5 topic-map**:
- Add row to §4 Divergences & Trade-offs
- Update §10 Integration History noting "Synthesis change pending"

### NEW (sub-aspect)

The new source covers the same concept but from a new angle (e.g. brings consumer perspective to a B2B framework).

**Action on L3 concept page**:
- Append source entry to `sources[]`
- §7 Source Detail: add full entry, emphasizing the new angle
- §1 Convergence: do not modify (the original convergence is still valid)
- §3 Divergence: consider whether the new angle conflicts with the original framing; if yes → escalate to CONTRADICTS

**Action on L3.5 topic-map**:
- §2 Authority Matrix: this book may become the primary for a related sub-topic that hadn't been split out before
- Consider whether to split the concept into two L3 pages (rare, requires Noah's call)

### NEW (concept)

The new source introduces a concept absent from the cluster — first appearance.

**Action**:
- Run `40-l3-concept-aggregation.md` Step 3 (`extract_new_concept`)
- §6 Concept Index in L3.5: add a row

## 4. The Whole-Book Process (incremental)

Step-by-step for a new book joining an existing cluster:

### 4.1 Pre-flight

- [ ] L0 + L1 done, `cluster_topic` set in relevance.json
- [ ] L3.5 topic-map loaded into context
- [ ] List of existing L3 concept pages cached (frontmatter `concept` + `aliases` for grep)

### 4.2 Run L2

Same template as fresh ingest, but:
- §6 Differential Value compares against **all books in the cluster**, not just one
- §8 Useful Skill Contributions defaults to `merge_into_skill` if a skill already exists for the cluster
- `concepts_to_promote` is annotated with action labels:

  ```yaml
  concepts_to_promote:
    - name: "Evidence Matrix"
      action: SUPPORTS
      target: "[[02_Wiki/概念与模型/Evidence Matrix]]"
    - name: "Investment Thesis Tree"
      action: REFINES
      target: "[[02_Wiki/概念与模型/Investment Thesis Tree]]"
    - name: "Margin of Safety Analysis"
      action: NEW (concept)
      target: null
  ```

### 4.3 Apply each merge tag

For each annotated concept, perform the §3 action set above. Process in this order:

1. All SUPPORTS first (lowest risk)
2. Then REFINES
3. Then NEW (sub-aspect)
4. Then NEW (concept) — creates new pages
5. CONTRADICTS last (highest risk, requires Noah review)

### 4.4 Update L3.5

Always update §8 Books table and §10 Integration History (regardless of merge results).

Update §2 / §3 / §4 / §6 / §7 based on the merge actions.

### 4.5 Update L4 skill (if applicable)

Per `60-l4-skill-distillation.md` §4 Merge flow.

### 4.6 End-of-run summary

Same structure as fresh ingest, but with merge-tag breakdown:

```
Incremental merge of "<new book>" into cluster "<topic>":

L2: 01_Raw/OpenClaw编译记录/2026-MM-DD-<slug>.md

L3 actions:
  SUPPORTS:    Evidence Matrix, Red-Flag Playbook
  REFINES:     Investment Thesis Tree (+ early-stage dimension)
  CONTRADICTS: Valuation Anchoring (Synthesis review pending — see <path>)
  NEW (concept): Margin of Safety Analysis

L3.5 updates: 02_Wiki/书籍深度编译/<topic>-cross-book-synthesis.md
  - §2 Authority Matrix: 1 row changed primary
  - §4 Divergences: +1 row
  - §8 Books: +1 row
  - §10 Integration History: +1 row

L4 updates: <slug>
  - Added reference: ${CODEX_SKILLS_PATH}/<slug>/references/<file>.md (§<section> appended)
  - Pointer card last_skill_sync: 2026-MM-DD

Pending Noah decisions:
  - Valuation Anchoring Synthesis: new book contradicts existing stance.
    Draft updated Synthesis attached in concept page (status: pending_review).
```

## 5. Edge Cases

### Multiple cluster matches

If the new book matches two existing clusters (e.g. "投资尽职调查" and "战略思维"):
- Pick the **primary** cluster based on RQ-match strongest, run the full merge against that one
- For the secondary cluster, perform a lighter merge: add the book to §8 Books table with `role: tertiary`, add to §6 Concept Index for any concepts it touches, but do not rewrite Authority Matrix

### Cluster bootstrap (first book triggering L3.5)

When a 2nd book on an existing topic arrives but there's no L3.5 yet:
- Run fresh ingest for both books (treat as starting cluster from scratch)
- During L3 concept creation, you'll be merging the 2nd book into newly-created L3 pages
- Create L3.5 from §50-l3-5-cross-book-synthesis.md

### Book that withdraws an earlier claim

Rare: an author publishes a revised position. Treat as CONTRADICTS targeting the *same author's* earlier book. Note the temporal sequence in §3 Divergence's 张力 column.

## 6. Quality Gates (incremental merge)

- [ ] Every `concepts_to_promote` entry has a merge tag (no untagged contributions)
- [ ] L3.5 §8 Books table updated
- [ ] L3.5 §10 Integration History row appended
- [ ] If any CONTRADICTS: L3 page Synthesis flagged for Noah, not silently overwritten
- [ ] L4 skill references updated if `merge_into_skill` was chosen
- [ ] No new L3 page created when an existing one (or alias) would have served (re-run uniqueness grep before NEW (concept))

## 7. Anti-patterns

- **Full re-extraction**: re-running L0 / L1 / L2 for previously-ingested books because "we have a new book." The old L2 reading-notes are still valid. Only run L0 / L1 / L2 for the *new* book.
- **Silent Synthesis overwrite**: detecting CONTRADICTS and rewriting Synthesis without flagging Noah. Synthesis is Noah's judgment — never overwrite silently.
- **Missing merge tag**: contributions without an explicit tag end up as ambiguous edits. Always tag.
- **Inflating Convergence**: marking everything as SUPPORTS to avoid the harder REFINES / CONTRADICTS analysis. Be honest about the new book's actual contribution.
- **Cluster scope creep**: shoehorning a book into a cluster because it has 1 vaguely related framework. If only 1 concept overlaps, it's not cluster membership — process as fresh ingest.

## 8. Reference: PE DD Cluster's Future Merges

The PE DD cluster currently has 5 books. When the 6th arrives (e.g. *Expectations Investing* if framed as a DD source, or a sector-specific DD book), this merger flow runs:

- L0 + L1 detect `cluster_topic: "投资尽职调查"`
- L2 compares against all 5 existing books in Differential Value
- Each new framework gets tagged against the existing concept set (Evidence Matrix, Investment Thesis Tree, Red-Flag Playbook, etc.)
- L3.5 page `02_Wiki/书籍深度编译/投资尽职调查-cross-book-synthesis.md` gets §8 / §10 update minimum, possibly §2 / §3 / §4
- `private-equity-investment-dd` skill's references receive the new content (or trigger Synthesis rewrite if CONTRADICTS)
