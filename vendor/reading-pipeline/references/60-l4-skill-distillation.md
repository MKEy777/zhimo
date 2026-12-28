# 60 — L4 Method / Skill Distillation

The pipeline's final output: a Codex skill that turns the cluster's concepts into a callable, repeatable workflow. Plus an Obsidian pointer card so Obsidian-side agents can find the skill.

This is the **only layer that produces something callable** by other agents. L2 / L3 / L3.5 are knowledge; L4 is capability.

## 1. Two Products, Always Both

L4 produces exactly two files (per skill):

| Product | Location | Role |
| --- | --- | --- |
| **Skill body** | `${CODEX_SKILLS_PATH}/<slug>/SKILL.md` + `${CODEX_SKILLS_PATH}/<slug>/references/*.md` | The actual skill that gets invoked |
| **Pointer card** | `${VAULT_PATH}/${PATHS.L4_SKILL_POINTERS}/<slug>.md` | Visibility for Obsidian-side agents |

**Hard rule**: a skill body without a pointer card is incomplete. Skip the pointer and the skill is invisible to any Obsidian search.

## 2. Decision: New Skill vs Merge Into Existing

Reference rubric: `02_Wiki/书籍深度编译/01_book2skill合并建议.md`. Summary:

| Situation | Decision |
| --- | --- |
| The methodology is frequently invoked AND no existing skill covers it | **New skill** |
| The methodology is occasionally invoked → merge into closest existing skill's references | **Merge** |
| The methodology is barely invoked → don't extract a skill yet; stay at L3 | **Hold** |

Concrete signals for "new skill":
- Frameworks have been called in ≥ 3 distinct project contexts (check `04_Projects/`)
- Multiple concepts (≥ 3 L3 pages) all serve the same procedural goal
- Noah has manually performed the same workflow ≥ 2 times in conversation
- An existing skill is feeling "stretched" to cover this — module proliferation

Concrete signals for "merge":
- The new methodology is a refinement of an existing skill's existing module
- The methodology overlaps significantly (> 50%) with an existing skill's coverage
- Existing skill's `references/` already has a placeholder for this content

## 3. New Skill Flow

### Step 1 — Pick the slug

- `<slug>` is lowercase, hyphen-separated, ≤ 30 chars
- Names a capability, not a topic (e.g. `private-equity-investment-dd`, not `pe-books-knowledge`)
- Disambiguate from existing skills — list `${CODEX_SKILLS_PATH}/` first

### Step 2 — Create the directory

```bash
mkdir -p ${CODEX_SKILLS_PATH}/<slug>/references
```

### Step 3 — Write the SKILL.md

Required sections (modeled on `${CODEX_SKILLS_PATH}/private-equity-investment-dd/SKILL.md`):

```markdown
---
name: <slug>
description: <one-paragraph trigger description — what input shapes invoke this skill, what tasks it handles, what is OUT of scope>
---

# <Title Case Skill Name>

<1-paragraph what-this-skill-does, with mention of the Reading Pipeline if applicable>

## Default Output

<list of artifacts the skill produces by default>

## Operating Contract

<numbered list of must-follow rules — these are the discipline gates>

## Source Book Pack

<list of books that fed this skill, with one-line per book; link to L3.5 cross-book synthesis>

## When Writing A <output type>

<list of references/*.md to consult>

## Quality Rules

<hard constraints — what NEVER to do>

## Self-Check Before Final

<verification checklist>
```

### Step 4 — Write the references

Each reference is one module. Modular structure mirrors the L3.5 §5 Integrated Architecture.

Typical reference set:

| Reference | Purpose |
| --- | --- |
| `workflow.md` | Step-by-step execution flow |
| `<module-1>-checklist.md` | Detailed checklist for module 1 |
| `<module-2>-playbook.md` | Module 2's decision rules / playbook |
| ... | one per major module |
| `source-books.md` | Provenance — which book contributed what (mirror of L3.5 §8) |
| `self-test.md` | Prompts to verify skill behavior |

Each reference is self-contained — don't paraphrase across files. Repetition is preferred over indirection because Codex loads only the references invoked.

### Step 5 — Create the pointer card

Use `07_Templates/skill-pointer模板.md`.

Path: `${VAULT_PATH}/${PATHS.L4_SKILL_POINTERS}/<slug>.md`

Critical fields:
```yaml
codex_skill_path: "${CODEX_SKILLS_PATH}/<slug>/SKILL.md"
codex_skill_slug: "<slug>"
source_concepts: ["Evidence Matrix", "Red-Flag Playbook", ...]
source_books_topic: "投资尽职调查"
source_l3_5_synthesis: "[[02_Wiki/书籍深度编译/投资尽职调查-cross-book-synthesis]]"
triggers: ["PE DD", "尽职调查报告", "IC memo", ...]
```

Pointer card body should be ≤ 150 lines. **Do not copy SKILL.md content** — pointer is an entry, not a mirror.

### Step 6 — Update L3 concept pages

For every concept in `source_concepts`, open its L3 page and update:

```yaml
used_by_skills:
  - <slug>
```

This closes the bidirectional link.

### Step 7 — Update L3.5 topic-map (if applicable)

If the skill emerged from a L3.5 cluster, update the cluster's §7 Skill Index:

```markdown
## 7. Skill Index

- [[02_Wiki/方法与流程/<slug>]] — created 2026-05-14
```

## 4. Merge-Into-Existing-Skill Flow

When the L2 / L3 work feeds an existing skill:

### Step 1 — Identify the receiving skill and module

```bash
ls ${CODEX_SKILLS_PATH}/<existing-slug>/references/
```

Pick the reference that semantically matches. If unsure, ask Noah or check the skill's SKILL.md "When Writing" section for the mapping.

### Step 2 — Append or insert

- Append a new sub-section to the relevant `references/*.md`
- Or, if the contribution is a new module, add a new `references/<new-module>.md` and register it in SKILL.md's "References" or "When Writing" section

### Step 3 — Update the pointer card

Open `02_Wiki/方法与流程/<existing-slug>.md`:
- Add to `source_concepts` if a new L3 concept was added
- Append to §8 Upgrade History (in pointer card template)
- Update `last_skill_sync` frontmatter date

### Step 4 — Update L3 concept page's `used_by_skills` if a newly-added concept is now used by this skill

### Step 5 — Update L3.5 §7 Skill Index entry's modification date

## 5. Pointer Card Discipline

The pointer card is a directory marker, not a content copy. **Strong constraints**:

- The pointer **never duplicates** SKILL.md operating rules. Pointer says "this skill exists, here's how to find it." SKILL.md says "this skill works like this."
- When the Codex skill's SKILL.md or references change, pointer card only updates §6 Structure mirror and `last_skill_sync` — **not content**.
- If you find yourself copying paragraphs from SKILL.md into the pointer card, you're doing it wrong.

The pointer is what `agent-routing-index.md` searches. It's how Obsidian-side agents discover the Codex skill exists. Without it, the skill is dark.

## 6. Frontmatter Contract (Pointer Card)

```yaml
---
type: method
skill_kind: codex-skill-pointer
reading_depth: L4
status: active
stage: present
domain: [strategy_research]
codex_skill_path: "${CODEX_SKILLS_PATH}/private-equity-investment-dd/SKILL.md"
codex_skill_slug: "private-equity-investment-dd"
source_concepts: ["Evidence Matrix", "Red-Flag Playbook", "Investment Thesis Tree"]
source_books_topic: "投资尽职调查"
source_l3_5_synthesis: "[[02_Wiki/书籍深度编译/投资尽职调查-cross-book-synthesis]]"
triggers: ["PE DD", "尽职调查", "IC memo", "投资判断"]
created: "2026-05-11"
updated: "2026-05-14"
last_skill_sync: "2026-05-14"
schema_ref: "_meta/reading-pipeline-schema.md#3-五层管道详细-spec"
tags:
  - type/method
  - skill_kind/codex-skill-pointer
  - reading_depth/L4
retrieval_priority: P0
---
```

## 7. Skill Quality Rules (Codex side)

These rules apply to the SKILL.md body, separate from the pointer:

- The skill description (frontmatter `description`) lists trigger shapes precisely. Vague descriptions cause Codex to under- or over-invoke the skill.
- Operating Contract numbered rules use must / never language — these are hard constraints
- Quality Rules section enumerates the failure modes
- Self-Check Before Final lists verifications the skill performs on its own output
- Every reference is self-contained — Codex pulls them on demand
- References are stable filenames (don't rename without updating SKILL.md cross-references)

## 8. Quality Gates (L4)

- [ ] Both products exist: `${CODEX_SKILLS_PATH}/<slug>/SKILL.md` AND `02_Wiki/方法与流程/<slug>.md`
- [ ] Pointer card's `codex_skill_path` is a real file (test by reading it)
- [ ] Pointer card has ≤ 150 lines (forces no content copying)
- [ ] All `source_concepts` listed in pointer card exist as L3 pages
- [ ] All L3 pages in `source_concepts` have this skill in their `used_by_skills`
- [ ] L3.5 topic-map's §7 Skill Index has been updated (if the skill comes from a cluster)
- [ ] SKILL.md description is specific enough to trigger correctly (test by reading it as if you were Codex deciding whether to invoke)

## 9. L4 Failure Modes (don't do these)

- **Skill without pointer**: writing `${CODEX_SKILLS_PATH}/foo/` but skipping `02_Wiki/方法与流程/foo.md`. The skill is invisible.
- **Pointer with content copy**: pasting SKILL.md operating rules into the pointer. The two will drift.
- **Vague SKILL.md description**: triggers like "for investment work" — too broad. Use specifics like "PE/VC/M&A/Pre-IPO investment due diligence, IC memo writing, red-flag scan, data request lists."
- **Concept page not back-linked**: L3 page has `used_by_skills: []` after the skill references it. The bidirectional link is mandatory.
- **Premature skill extraction**: building a skill from L3 concepts that haven't been called twice yet. Hold at L3 until the call pattern is real.

## 10. Existing Skill: private-equity-investment-dd

This is the reference implementation. Inspect:
- `${CODEX_SKILLS_PATH}/private-equity-investment-dd/SKILL.md` (10KB) — the SKILL.md shape
- `${CODEX_SKILLS_PATH}/private-equity-investment-dd/references/` (15 files, ~110KB total) — the reference modularization
- (To create) `02_Wiki/方法与流程/private-equity-investment-dd.md` — pointer card

Note: the pointer card for `private-equity-investment-dd` does NOT yet exist as of 2026-05-14. Creating it is Phase 4 of the reading pipeline rollout. See `02_Wiki/投资尽调/私募股权投资尽调报告 Skill 总索引.md` for the existing partial pointer.

## 11. After L4 Completes

- Update `_meta/agent-routing-index.md` so the skill is discoverable by intent
- Update `_meta/reading-index.md` with the new L4 entry
- If a new skill: add to the global skill registry in `_meta/agent-context-pack.md`
- End-of-run summary should list both products with paths

## 12. Reference Quality Bar

A high-quality L4 skill, 6 months after creation, still produces consistent output across invocations. Drift happens when:
- L3 concept pages change but skill references aren't updated
- New books add Divergences that the skill's Synthesis didn't absorb
- Pointer card and SKILL.md fall out of sync

Quarterly re-distillation (see `80-quality-gates.md`) checks for L4 drift.
