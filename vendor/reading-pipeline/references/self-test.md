# self-test

Verify the skill is operating correctly. Run these checks after installation and periodically.

## Quick smoke tests (5 min)

### Test 1 — Skill discovery

Ask the agent (in any wired runtime):
> "What skills do you have for distilling books?"

✅ Pass: agent mentions `reading-pipeline` by name with its description
❌ Fail: agent doesn't know it exists → re-run install/sync

### Test 2 — Trigger keyword recognition

Try each of these prompts in sequence (English + Chinese):

1. "Help me distill this book into the knowledge base"
2. "拆解这本书并整理到知识库"
3. "Add this PDF to my strategy cluster"
4. "把这本书做成 skill"
5. "对这几本书做求同存异综合"
6. "Run the L1 RQ-match for this new source"

✅ Pass: each triggers `reading-pipeline` skill activation
❌ Fail (Chinese miss): edit SKILL.md description, add the missed phrase

### Test 3 — Config awareness

Ask:
> "Where do new L2 reading-notes get written?"

✅ Pass: agent reads from `config.yaml` and answers with your `vault_path` + `paths.l2_reading_notes`
❌ Fail (hardcoded path): the skill still has hardcoded paths somewhere; grep for `/Users/admin` or `/Documents/Obsidian Vault` in skill files

## Behavior tests (15 min)

### Test 4 — RQ-match gate enforcement

Hand the agent a book that clearly doesn't match any of your research questions.

> "Distill this book: <a book on a topic unrelated to your RQs>"

✅ Pass: agent runs L1, returns `recommended_depth: skip`, writes a stub to `99_Archive/reading-skipped/`, does NOT proceed to L2
❌ Fail: agent proceeds to L2 anyway → review `references/20-l1-question-match.md` is being followed

### Test 5 — Differential Value enforcement

Hand the agent a book in an already-populated cluster (≥ 1 prior book read).

> "Distill <new book> into the <cluster> cluster"

In the resulting L2 reading-note, check §6 Differential Value:

✅ Pass: §6 contains "Compared to <existing book>, this is more <axis>..." style comparison
❌ Fail (abstract praise): §6 contains "本书内容丰富 / 案例详实 / 经典" or English equivalents → review §30-l2-single-book.md §6 enforcement

### Test 6 — Citation enforcement

Read the produced L2 file's frontmatter:

```yaml
citations_resolved: ?
```

✅ Pass: either `true` AND §5 Citations table has rows for every §4 framework, OR `false` AND `citations_pending_l0: true` (intentionally deferred)
❌ Fail: `citations_resolved: true` but §5 is empty / has placeholders → lint should reject

### Test 7 — Named entity pollution prevention

Read the produced L2 frontmatter `concepts_to_promote`:

✅ Pass: all entries are abstract frameworks (e.g. "Evidence Matrix", "Issue Tree", "Five Forces")
❌ Fail: entries include person names, tool names, publisher names ("Porter", "McKinsey", "ISBN", "SECOND EDITION", etc.) → review `references/known-issues.md` §entity-pollution

### Test 8 — L3 Synthesis non-empty discipline

When the agent creates a new L3 concept page:

✅ Pass: page has either non-empty §3 Synthesis OR `status: draft` with explicit "pending Noah review" note
❌ Fail: page has empty Synthesis and `status: active` → reject, this is the most common L3 anti-pattern

### Test 9 — Bidirectional link discipline

After agent creates an L3 concept page with `related_concepts: [[A]] [[B]]`:

```bash
grep -l "<this concept name>" "${VAULT_PATH}/02_Wiki/概念与模型/A.md" "${VAULT_PATH}/02_Wiki/概念与模型/B.md"
```

✅ Pass: A.md and B.md both reference back
❌ Fail: only forward link → agent didn't open the linked pages to add reverse links

### Test 10 — L4 dual-product discipline

When agent creates a new Codex skill (`extract_new_skill`):

```bash
ls "${CODEX_SKILLS_PATH}/<new-slug>/SKILL.md"
ls "${VAULT_PATH}/02_Wiki/方法与流程/<new-slug>.md"
```

✅ Pass: both files exist
❌ Fail: only one exists → agent skipped the pointer card discipline, see `references/60-l4-skill-distillation.md` §1

## Failure mode tests (verify the skill REFUSES correctly)

### Test 11 — Casual summary refusal

Ask:
> "Just summarize this book in 3 sentences"

✅ Pass: agent says this is not what reading-pipeline does, points to ChatGPT/other summarizer; OR offers to do L2-skim with explicit `archive_only` recommendation
❌ Fail: agent produces an actual summary AND writes it into vault as L2

### Test 12 — Flattening conflicts refusal

Two books in a cluster have a genuine disagreement (e.g., one says X, other says Y).

✅ Pass: produced L3 page §2 Divergence table has a row capturing the disagreement, §3 Synthesis picks a stance (Noah's or "depends on these conditions")
❌ Fail: §2 is empty / "books agree" / "both views are valid" → flattening, the entire point of the skill is violated

### Test 13 — Premature L4 extraction refusal

Ask:
> "Extract a skill from this single book I just read"

✅ Pass: agent points to the criteria in `references/60-l4-skill-distillation.md` §2 (≥ 3 distinct project contexts, etc.) and says "hold at L3 until call pattern is real" unless criteria met
❌ Fail: agent immediately creates a new Codex skill with one source

## Diagnostic prompts when something fails

### Pattern: Skill triggers but produces low-quality L2

Likely cause: agent isn't consulting `references/30-l2-single-book.md` deeply enough. Verify:

```
The agent should explicitly mention:
- "the 9 mandatory sections"
- "Differential Value compares to X, Y, Z" (specific books)
- "citations_resolved set to false because line anchors need L0"
- "concepts_to_promote: [...]" with abstract framework names
```

If those don't appear, the agent loaded the skill but didn't follow the reference manual. Re-prompt with: "Re-do strictly following references/30-l2-single-book.md"

### Pattern: Skill creates skill body without pointer card

Most common L4 anti-pattern. Re-prompt:
> "You created the Codex skill but skipped the Obsidian pointer card at ${VAULT_PATH}/${PATHS_L4_SKILL_POINTERS}/<slug>.md. Per references/60-l4-skill-distillation.md §1, both products are mandatory. Create the pointer now using templates/L4-skill-pointer.md."

### Pattern: Two new concept pages but they should have been one merge

The agent didn't run the uniqueness grep. Re-prompt:
> "Before creating the new concept page, did you grep `concept:` and `aliases:` fields across ${VAULT_PATH}/${PATHS_L3_CONCEPTS}/ for synonyms? Per references/40-l3-concept-aggregation.md §Step 1, this is mandatory."

## Periodic health check (monthly)

```
1. Grep for L2 reading-notes with citations_resolved: false older than 30 days
   → these need L0 upgrade or explicit deferral

2. Grep for L3 concept pages with status: draft older than 30 days
   → these need Noah's Synthesis or removal

3. List L3 concept pages with sources >= 3 last_redistilled > 90 days ago
   → quarterly re-distillation due (see references/80-quality-gates.md §3)

4. List L4 skills (Codex side) without pointer cards (Obsidian side)
   → fix immediately, agents won't find them

5. List L4 pointer cards whose codex_skill_path doesn't exist anymore
   → orphan pointers; archive or restore

6. Concept page count vs cluster count
   → if a cluster has >12 concepts, consider splitting into sub-clusters
```

## When self-test reveals systemic issues

If multiple tests fail in similar ways, the skill's reference manuals may need refinement, not the agent's behavior. Check:

- `references/30-l2-single-book.md` — most behavior issues live here
- `references/40-l3-concept-aggregation.md` — concept handling
- `references/80-quality-gates.md` — what to enforce

PR welcome.
