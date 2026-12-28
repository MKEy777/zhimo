# 40 — L3 Concept Aggregation

Turn `concepts_to_promote` from L2 into durable wiki-concept pages at `02_Wiki/概念与模型/`. This is the layer where **求同存异** actually happens.

## 1. The L3 Page

- **Template**: `${VAULT_PATH}/${PATHS.TEMPLATES}/wiki-concept-multi-source模板.md`
- **Location**: `${VAULT_PATH}/${PATHS.L3_CONCEPTS}/<concept-name>.md`
- **Frontmatter type**: `wiki-concept`

Each page represents one atomic concept, model, framework, or principle that is **independent of any single source**. The point is to abstract the concept above its origin book.

## 2. Entry Decision Tree

For each entry in L2's `concepts_to_promote`:

```
For concept C from L2:
  │
  ▼
Step 1: Uniqueness Grep
  grep concept name + likely Chinese/English aliases
  across 02_Wiki/概念与模型/ frontmatter
  │
  ├── No match
  │     │
  │     ▼
  │   extract_new_concept (Step 3)
  │
  └── Match found
        │
        ▼
      merge_into_concept (Step 4)
```

### Step 2 — Uniqueness Grep (always do first)

```bash
# Search concept field
grep -riE "^concept:\s*\"?<concept-name>" "${VAULT_PATH}/02_Wiki/"

# Search aliases field (handles Chinese/English variants)
grep -riE "^\s*-\s*\"?<concept-name>\"?$" "${VAULT_PATH}/02_Wiki/" | grep -B1 aliases

# Also fuzzy-search filenames
find "${VAULT_PATH}/${PATHS.L3_CONCEPTS}/" -iname "*<keyword>*"
```

If the concept appears with a similar name in any form:
- Same idea, slightly different name → **merge** (don't fork — `Evidence Matrix` and `证据矩阵` are not separate pages)
- Same name, different idea → flag to Noah; one of them needs a more precise name
- Same idea, the existing page is a higher abstraction → merge as a sub-aspect (use `NEW (sub-aspect)` tag)

### Step 3 — `extract_new_concept` (when no existing page found)

1. Copy `07_Templates/wiki-concept-multi-source模板.md` to `02_Wiki/概念与模型/<concept-name>.md`
2. Fill frontmatter:
   - `concept`: the precise name (prefer English if the concept originated in English literature, e.g. `Evidence Matrix`)
   - `aliases`: list every plausible synonym in both Chinese and English so future grep catches them
   - `sources`: one entry pointing back to the L2 reading-note
3. Fill sections per the template, with discipline:
   - **§1 一句话定义**: ≤ 30 chars
   - **§2 Convergence**: even with 1 source, frame what the source asserts as "目前唯一来源主张..."
   - **§3 Divergence**: must exist. With only 1 source, write "待第二个 source 加入后填充" + list known trade-off dimensions you expect future sources to disagree on
   - **§4 Synthesis**: **Noah's judgment**. If empty, the page should not exist yet. Either get Noah's judgment now, or hold the page in a draft state (`status: draft`) until Noah weighs in
   - **§5 Operational Form**: convert the concept into 2-5 numbered steps. This is what makes it agent-callable
   - **§6 Triggers**: keywords + scenario descriptions. **This is the hook for future retrieval in non-original contexts.** Spend effort here
   - **§7 Source Detail**: expand each source's `take` into 4 sub-points (Take / Verbatim / Unique angle / Limits)
   - **§8 Related Concepts**: link out to upstream / downstream / parallel / conflicting concepts. **Add backlinks on the other end** in the same operation
   - **§9 Skills That Use This Concept**: leave empty for now; updated by L4 (`60-l4-skill-distillation.md`) when a skill references this concept

### Step 4 — `merge_into_concept` (when match found)

Open the existing L3 page. Make four changes:

1. **Frontmatter `sources[]`**: append a new entry for the new book. Format:
   ```yaml
   sources:
     - book: "<existing-book-slug>"
       section: "..."
       take: "..."
     - book: "<new-book-slug>"          # ← new
       section: "..."
       take: "<one-line contribution from new book>"
   ```

2. **Tag the new contribution** with one of:
   - **SUPPORTS**: the new source confirms an existing Convergence point → append `(also: <new-book>)` to that point
   - **REFINES**: the new source adds a dimension / case → add a row or sub-bullet to Convergence
   - **CONTRADICTS**: the new source disagrees with an existing claim → add a row in §3 Divergences table
   - **NEW (sub-aspect)**: new angle on the same concept → add Source Detail entry in §7

3. **Re-evaluate §4 Synthesis**: if the new source is CONTRADICTS or REFINES significantly, Synthesis may need rewriting. Flag to Noah if so — don't silently overwrite Noah's prior judgment.

4. **Update §10 History**: append a row recording the merge.

## 3. Critical Discipline: Divergences

The §3 Divergence section is **mandatory** even for single-source pages. Single-source Divergences look like:

```markdown
## 3. Divergence / Trade-offs

**单源时的占位**:
- 已知 trade-off 维度: 严格性 vs 操作性, 适用阶段(early-stage vs mature)
- 待补 source: 《<book>》对 early-stage 场景可能有不同主张
```

When the second source arrives, this section gets populated for real. The placeholder forces forward-looking attention to where conflicts might arise.

## 4. Critical Discipline: Synthesis

§4 (My Synthesis) is the **reason the page exists**. If Synthesis is empty, the page is a glorified bibliography.

Acceptable Synthesis content:
- Noah's stance on the convergence / divergence (which source's take is more applicable to Noah's context, why)
- The conditions under which different sources' takes apply
- User-specific adaptation: "Source A says X, Source B says Y. For [stage / context], I follow X but with the Y caveat about [condition]."

Unacceptable:
- Repeating what's in Convergence
- Listing each source's view without judgment
- "需要进一步研究" (this is a punt — either commit to a judgment or hold the page as draft)

If you (the agent) can't produce a Synthesis on Noah's behalf, leave it blank but mark `status: draft` and flag in the end-of-run summary that Noah needs to fill this in. **Do not ship a `status: active` page with empty Synthesis.**

## 5. Frontmatter Contract

```yaml
---
type: wiki-concept
concept: "Evidence Matrix"
aliases: ["证据矩阵", "claim-evidence-source 链", "证据汇总"]
status: active   # or draft if Synthesis is empty
stage: arrange
domain: [strategy_research, knowledge_ops]
sources:
  - book: "book3-pe-handbook"
    section: "§第十一章 第3节"
    take: "尽调结论必须落到 claim→evidence→source→status→gap→implication 六元组"
related_concepts: ["Red-Flag Playbook", "Investment Thesis Tree"]
used_by_skills: ["private-equity-investment-dd"]
contradictions: []
last_redistilled: "2026-05-14"
created: "2026-05-14"
updated: "2026-05-14"
schema_ref: "_meta/reading-pipeline-schema.md#3-五层管道详细-spec"
tags:
  - type/wiki-concept
  - reading_depth/L3
retrieval_priority: P1
---
```

`used_by_skills` is initially empty and populated by L4 when a skill references the concept. Keep `aliases` aggressive — every search miss is a fork waiting to happen.

## 6. Bidirectional Linking

When you add `[[<other-concept>]]` in Section 8 (Related Concepts), open `<other-concept>.md` and add the reverse link. Half-built bidirectional links are a frequent source of vault rot.

Same for `used_by_skills`: when L4 references this concept, the L3 page's `used_by_skills` must be updated. Don't trust the L4 stage to remember — explicitly call it out in the L4 step.

## 7. Quality Gates (L3)

- [ ] §4 Synthesis is non-empty (or page is `status: draft`)
- [ ] §3 Divergence exists (placeholder for single-source is acceptable; empty is not)
- [ ] §5 Operational Form is concrete (steps, not prose)
- [ ] §6 Triggers has keywords + at least 1 scenario description
- [ ] Frontmatter `aliases` includes both Chinese and English variants
- [ ] Bidirectional links done (every outgoing `[[]]` has a return link)
- [ ] No duplicate page: grep verified no existing concept with overlapping name/aliases

## 8. L3 Failure Modes (don't do these)

- **Forking concepts**: creating `Evidence Matrix` when `证据矩阵` exists. Always grep aliases first.
- **Empty Synthesis**: a page with sources but no Noah judgment. Either hold as draft or merge into existing.
- **Trigger fields with original-book vocab only**: if Triggers only contain words from the book of origin, the concept won't be found in adjacent contexts. Add cross-domain keywords.
- **Skipping Divergence**: writing Convergence-only single-source pages. Force the placeholder.
- **Half-linked**: adding `[[concept-A]]` in concept-B without adding `[[concept-B]]` to concept-A.

## 9. Reverse Flow: From L3 to L4

If a concept page accumulates `sources ≥ 3` and `used_by_skills` is empty, that's a signal: the concept is mature but uncalled. Flag it during quarterly re-distillation as a skill candidate (see `80-quality-gates.md` quarterly routine).

## 10. After L3 Completes

For each new / updated concept page:

1. Confirm bidirectional links
2. If a new page: update `_meta/reading-index.md` and `_meta/agent-routing-index.md` (Routes for "Explain a concept" intent should find this page)
3. If the page now has sources from ≥ 2 books and they share a topic → consider L3.5 cluster update (`50-l3-5-cross-book-synthesis.md`)
4. If the page is now referenced by a skill update → update the pointer card (`60-l4-skill-distillation.md`)

## 11. Reference Quality Bar

A high-quality L3 page can be found by an agent in a different context (e.g. while doing competitor research, even though the original source was a PE book) via its `Triggers` section. If the concept can only be found by searching for the original book title, the L3 abstraction has failed.
