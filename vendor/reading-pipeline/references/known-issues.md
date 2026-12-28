# known-issues

Documented pitfalls and how to avoid them. Read this **first** when something goes wrong, before re-prompting the agent or editing the skill.

## Issue 1 — Named entity pollution in `concepts:` frontmatter

### Symptom
Reading note frontmatter has `concepts:` (or older OpenClaw-style `concepts:`) field populated with person names, publisher names, version strings, book title fragments:

```yaml
concepts: ["IC", "IR", "Alpha", "SECOND", "EDITION", "BARRA", "RICHARD", "GRINOLD", "RONALD", "KAHN", "MBA", "DNA"]
```

(Real example from a quant book that should have produced `concepts: ["Fundamental Law of Active Management", "Information Coefficient", ...]`)

### Root cause
Legacy OpenClaw entity extraction used TF-IDF + capital-letter pattern matching. It treated frequent capitalized terms as concepts. This produces:

- Author names (Porter, Patty McCord)
- Publisher / version metadata (ISBN, SECOND EDITION, BBP)
- Acronyms (DNA, MBA, CEO, OEM)
- Book title fragments split by tokenizer (Pyramid + Principle, Triple + Barrier)

### Fix
**Reading-pipeline v1.0 explicitly forbids this.** The L2 template's `concepts_to_promote:` must contain only abstract frameworks, named by their H3 heading in §4 Reusable Frameworks. The lint at `references/80-quality-gates.md` §L2 rejects named entities.

### Clean-up if you have polluted vaults
1. Grep all reading-notes for `concepts:` containing single-character or short uppercase fragments:
   ```bash
   grep -rE '"(IC|IR|MBA|DNA|CEO|ISBN|PPT|SDK|...)"' "${VAULT_PATH}/01_Raw/"
   ```
2. For each match, decide:
   - Mark the note `status: superseded` if you'll re-do it via this pipeline
   - Or clean the `concepts:` field manually

3. Check for downstream pollution in your OpenClaw backend (if you have one):
   ```bash
   ls ~/.openclaw/workspace/knowledge/02_learning/*/concepts/*.md 2>/dev/null
   # Look for files like `dna.md`, `mba.md`, `grinold.md`, `richard.md`, `second.md`
   # These are auto-created concept stubs that should be deleted.
   ```

## Issue 2 — Empty `Synthesis` shipping as `status: active`

### Symptom
L3 concept page exists, has sources, but §3 Synthesis is empty or contains "depends on context" / "needs further research" / restated convergence.

### Root cause
The agent treated the L3 page as a bibliography rather than a position. The `Synthesis` section is the **reason the page exists** — without it, the page is noise.

### Fix
- Use `status: draft` instead of `status: active` when Synthesis cannot yet be filled with judgment
- Add an explicit comment: `> Synthesis pending Noah review`
- For each `draft` concept, set a 30-day timer for Noah to fill or archive (`references/self-test.md` §Periodic health check)
- The lint in `references/80-quality-gates.md` §L3 will reject `status: active` + empty Synthesis

## Issue 3 — Concept page forking instead of merging

### Symptom
Two pages exist for the same concept:
- `Evidence Matrix.md` (English)
- `证据矩阵.md` (Chinese translation)

Or:
- `Issue Tree.md`
- `Hypothesis Tree.md` (which is actually an evolution of Issue Tree)

### Root cause
Agent skipped the uniqueness grep in `references/40-l3-concept-aggregation.md` §Step 1 before creating a new page.

### Fix
- Before creating any new L3 page, grep `concept:` AND `aliases:` across `${VAULT_PATH}/${PATHS_L3_CONCEPTS}/`
- Be aggressive with `aliases:` — include both Chinese and English variants, common synonyms, and likely abbreviations
- When in doubt: ask user before creating (the cost of asking is small; the cost of a fork is high)

### Clean-up
- Merge the duplicates: pick canonical name, copy content + sources from the other, delete the duplicate, update all backlinks
- Add a redirect note at the deleted page's old location pointing to the canonical

## Issue 4 — L4 skill without Obsidian pointer card

### Symptom
A new skill exists at `${CODEX_SKILLS_PATH}/<slug>/SKILL.md` but no `${VAULT_PATH}/${PATHS_L4_SKILL_POINTERS}/<slug>.md`.

### Root cause
Agent treated SKILL.md creation as "done" without producing the pointer card. This is the most frequent L4 anti-pattern.

### Effect
The skill is **invisible to Obsidian-side agents** searching for "methods" or "SOPs". Even if Codex/Hermes know about it, Obsidian search won't surface it.

### Fix
Create the pointer card using `templates/L4-skill-pointer.md`. The pointer card body is ≤ 150 lines, does NOT duplicate SKILL.md content, only provides:
- Trigger keywords
- Source concepts (L3 backlinks)
- Source topic (L3.5 backlink)
- Codex skill path
- Boundaries vs neighboring skills

See `references/60-l4-skill-distillation.md` §5 for the full contract.

## Issue 5 — Old reading skills still being triggered

### Symptom
When asking for book distillation, agent invokes:
- `reading-knowledge-compiler` (deprecated)
- `deep-reading-domain-memory` (deprecated)
- `reading-note-operating-system` (narrow scope)

instead of `reading-pipeline`.

### Root cause
Predecessor skills still exist in `${HERMES_SKILLS_PATH}/openclaw-imports/` and their descriptions still trigger. Their backend tooling is broken (the `reading_compiler.py` path no longer exists), but their SKILL.md frontmatter still gets matched by the agent's skill selector.

### Fix
Mark the predecessor skills as superseded — see `INSTALL.md` §3 for the sed-based fix:

```bash
for old in reading-knowledge-compiler deep-reading-domain-memory reading-note-operating-system; do
  legacy="$HOME/.hermes/skills/openclaw-imports/$old/SKILL.md"
  if [ -f "$legacy" ]; then
    # Add status: superseded to the YAML frontmatter
    sed -i.bak '1a\
status: superseded\
superseded_by: reading-pipeline' "$legacy"
  fi
done
```

Then re-run `python3 ~/.hermes/bin/sync-openclaw-skill-router.py` to refresh Hermes routing.

## Issue 6 — Pipeline runs but no Obsidian output

### Symptom
Agent reports completion. L0 / L1 files in `${SCRATCH_PATH}/` exist. But nothing appears in `${VAULT_PATH}/01_Raw/`.

### Root cause
Either:
- `vault_path` in `config.yaml` is misconfigured
- Agent doesn't have write permission to vault path
- Vault path uses `~` and agent didn't expand it

### Fix
1. Confirm `config.yaml` has `vault_path` set to an absolute path (or `$HOME/...`)
2. Test write permission:
   ```bash
   touch "${VAULT_PATH}/01_Raw/test-write.tmp" && rm "${VAULT_PATH}/01_Raw/test-write.tmp"
   ```
3. If using a sandboxed agent runtime, ensure vault is in the allow-list

## Issue 7 — `domain:` field uses non-canonical values

### Symptom
L2/L3/L3.5 frontmatter has `domain: ai-productivity` instead of `domain: ai_tools` (or your canonical taxonomy).

### Root cause
Agent invented a domain rather than picking from your `canonical_domains` list in `config.yaml`.

### Effect
- Dataview queries miss the note
- Filters in your routing index break
- Future search by domain returns inconsistent results

### Fix
- The lint in `references/80-quality-gates.md` §L2 should check this — verify the lint is running
- Agent's prompt for L2 should explicitly load `canonical_domains` from config and pick one
- Periodically grep for non-canonical domains:
  ```bash
  # Get all unique domains used in vault
  grep -rh "^domain:" "${VAULT_PATH}/01_Raw/" "${VAULT_PATH}/02_Wiki/" | sort -u
  ```

## Issue 8 — Old `_scratch/` artifacts accumulating

### Symptom
`${SCRATCH_PATH}/` directory grows unbounded. Each book ingest leaves txt + headings + index.json.

### Reasoning
Scratch artifacts (L0/L1) are intentionally transient. They're useful only:
- Immediately after L0 (input to L1)
- Immediately after L1 (input to L2)
- For later citation upgrade (when `citations_pending_l0: true` flips to `false`)

### Fix
Periodically clean (or add to your `cron`):
```bash
# Remove _scratch projects whose L2 reading-notes are >= 90 days old AND have citations_resolved: true
# (i.e., L0 anchors are no longer needed)
# Detail: see future scripts/promote.py
```

For now, manual cleanup is fine. Just don't `rm -rf scratch_path` blindly — any reading-note with `citations_pending_l0: true` still needs its L0 source.

## Issue 9 — Citations §section anchors break across book editions

### Symptom
You upgrade a book to a new edition. The L2 reading-note's `(source: §第三章)` anchor now points to wrong content.

### Mitigation
- Citation format already includes `§<chapter>` rather than page numbers (more stable across editions)
- For high-stakes citations, also include the L0 `headings-md-line-N` reference (per `references/30-l2-single-book.md` §5)
- When upgrading a book edition, treat it as a new book ingest with the merge tag `REFINES` (the framework hasn't changed, only the textual anchors)

## Issue 10 — `reading-pipeline` itself becomes inconsistent over time

### Symptom
Different sessions / agents / runtimes produce L2 reading-notes with slightly different structure.

### Root cause
The skill is a moving target. As you improve `references/`, older outputs reflect the older versions.

### Mitigation
- Keep `CHANGELOG.md` updated with breaking changes to the L2/L3/L3.5 schemas
- Quarterly re-distillation (`references/80-quality-gates.md` §3) catches drift
- The `schema_ref:` frontmatter field on every output records which schema version it was produced under

## Issue tracker

Found a new issue? Add it here. Format:
- Symptom (observable)
- Root cause (mechanism)
- Fix (concrete action)
- Optional: clean-up if applicable
