# skill-bridges

How `reading-pipeline` cooperates with other skills. Each bridge describes:
- **When**: which layer triggers the bridge
- **Hand-off**: what the bridge expects to receive / produce
- **Fallback**: what to do if the bridge skill isn't available

## Bridge 1 — `docling` (PDF/EPUB/DOCX extraction)

### When
L0 Raw Extract. Primary extraction tool for most file formats.

### Hand-off

```
reading-pipeline (L0):
  "Extract <source_file> into text + headings outline,
   save to ${SCRATCH_PATH}/${PROJECT_SLUG}/${BOOK_SLUG}.txt
   and ${BOOK_SLUG}-headings.md"

→ docling: invokes its CLI / API on the source
  outputs structured Markdown with headings preserved

← reading-pipeline parses docling output:
  - Extract plain text → ${BOOK_SLUG}.txt
  - Extract heading hierarchy → ${BOOK_SLUG}-headings.md
  - Update index.json with chars/headings/sample
```

### Fallback if docling unavailable
- `pandoc -f epub -t plain <file>` or `pandoc -f docx -t plain <file>`
- `pdftotext -layout <file>` (for text PDFs)
- `ocrmypdf <file> | pdftotext -` (for scanned PDFs)
- Manual: open the file, copy text, paste into a `.txt`

### Quality notes
- docling is preferred for **heading preservation** (critical for L0 quality gate: `headings ≥ chapter_count`)
- pandoc loses some heading hierarchy on complex EPUBs
- pdftotext loses all structure — generate synthetic headings every 1-2 pages and flag in L2 §0

## Bridge 2 — `book-collector` / `ebook-finder`

### When
**Before** L0, when the user only says "distill <book title>" without providing a file.

### Hand-off

```
reading-pipeline:
  "User wants to distill 'Good Strategy / Bad Strategy' — no file provided.
   Find a legal source file."

→ ebook-finder: searches for legal EPUB-first / PDF-second
  - Open access / public domain copies
  - Official publisher / library copies
  - Returns: candidate URLs or local paths

→ book-collector (if maintaining a local library):
  Checks local inventory first, downloads only if not present
  Normalizes metadata (ISBN, author, edition)

← reading-pipeline (L0):
  Once source_file is confirmed, proceed with L0 extraction
```

### Fallback if neither available
- Ask user to provide the file directly
- Don't proceed with L0 without a source

### Anti-patterns (per ebook-finder's own SKILL)
- Do NOT use these bridges for piracy, shadow libraries (Z-Library, LibGen, etc.), DRM bypass
- Stick to legal sources

## Bridge 3 — `pdf` / `docx` / `xlsx` / `pptx` (Anthropic skills)

### When
Specific file format quirks beyond docling's coverage.

### Hand-off

```
reading-pipeline (L0):
  detects format → if specialized handling needed:
    PDF with forms / tables → pdf skill
    DOCX with comments / tracked changes → docx skill
    Tabular data extracted from source → xlsx skill
    Slides / decks → pptx skill
```

### When NOT to bridge
For straight-through text extraction, stay with docling — these specialized skills are heavier and overkill for L0.

## Bridge 4 — `obsidian` / vault-specific writing

### When
L2 / L3 / L3.5 / L4 pointer card writing — anytime output goes into the vault.

### Pattern
reading-pipeline writes plain Markdown. The frontmatter follows Obsidian conventions but is also compatible with Logseq / plain Markdown.

If you use Obsidian:
- The vault auto-indexes new files
- Dataview queries pick up the new `type:` / `domain:` / `reading_depth:` frontmatter fields
- Backlinks work via `[[]]` syntax

If you use another tool:
- Most modern PKM tools (Logseq, Roam, plain Markdown editors) handle the same frontmatter + wiki-link syntax
- Adapter for non-standard tools: customize `paths:` in `config.yaml`

### No live integration needed
reading-pipeline doesn't talk to Obsidian's API — it just writes Markdown files. Obsidian (or your tool) detects new files via filesystem watcher.

## Bridge 5 — `lark-*` family (Feishu / Lark integration)

### When
**Optional**: pushing produced reading-notes / cluster summaries to Feishu for sharing with team / external collaborators.

### Hand-off

```
reading-pipeline produces L2 / L3 / L3.5 / L4 pointer in vault.

User says "把这个 cluster 推送到飞书文档":

→ lark-doc skill:
  - Reads vault file
  - Converts Markdown → DocxXML or Markdown for Feishu Docs v2
  - Creates / updates a Feishu doc
  - Returns Feishu doc URL
```

### Pattern
This is **outbound** — the source of truth stays in vault, Feishu is a publication channel.

## Bridge 6 — `xiaohongshu-publish` (小红书发布)

### When
**Optional**: distilling content for personal-brand publication on social platforms (e.g. Xiaohongshu / 小红书).

### Hand-off

```
reading-pipeline produces cluster L3.5 + several L3 concepts.

User: "把'战略思维 cluster'改写成小红书笔记发布"

→ This is OUT OF SCOPE for reading-pipeline per se.
  reading-pipeline only handles distillation → vault.
  Publication is a downstream concern.

  The user should:
  1. Read the L3.5 cross-book synthesis in vault
  2. Manually craft the social-friendly version, OR
  3. Use a separate skill: `xiaohongshu-publish` or `xhs-visual-system`
```

### Why not auto-publish?
- Publication requires editorial judgment (which concepts to feature, hook, narrative voice)
- Output formats differ (long-form structured vs short-form persuasive)
- Different audience contracts (knowledge base = self-use, public = audience)

This boundary keeps `reading-pipeline` focused on its core: **build durable knowledge, not produce content**.

## Bridge 7 — Search / RAG skills (future)

### When
Once vault accumulates many L3 concepts, future queries like "how do I think about pricing?" should retrieve relevant concepts.

### Pattern (planned)
- A RAG skill indexes the vault's L3 / L3.5 pages
- It queries by user intent
- Returns top concepts with their Triggers section + Synthesis
- User decides which to deep-read

### Current state
Not implemented. Manual: Obsidian's built-in search + the `_meta/agent-routing-index.md` agent route table.

## Bridge anti-patterns (don't do these)

### ❌ Coupling tightly to a specific runtime's skills

reading-pipeline should work even if `docling` / `book-collector` aren't installed. Always have fallbacks.

### ❌ Auto-publishing without explicit user consent

Never auto-push to social / external channels. The pipeline produces internal knowledge; publication is always a user-driven follow-up.

### ❌ Modifying vault files outside `paths:` in config.yaml

Skills should never touch files outside their declared write paths. If `reading-pipeline` writes to `paths.l2_reading_notes`, it should not also write to `04_Projects/` or `05_Outputs/` (those belong to other skills / user).

### ❌ Hard-coding skill names

Skill bridges are **soft** — use intent ("extract text from PDF") rather than skill name ("call docling"). This keeps the bridge resilient if you swap skills.

## Adding new bridges

PRs welcome. Format:
- Bridge N — `<other-skill-name>`
- When (which layer triggers)
- Hand-off (data flow)
- Fallback (if other skill unavailable)
- Anti-pattern notes
