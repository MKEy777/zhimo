# 10 — L0 Raw Extract

Faithful extraction of the source file into a `_scratch/<project>/` directory. No interpretation, no shortening, no skipping.

## 1. Output Contract

For each source file, produce exactly three artifacts in `${SCRATCH_PATH}/<project>/`:

| File | Purpose | Format |
| --- | --- | --- |
| `<slug>.txt` | Full plain text | UTF-8 text |
| `<slug>-headings.md` | Hierarchical chapter / section outline | Markdown bullet list, every line is one heading; preserve order |
| `index.json` | Project-level metadata for all books in this scratch project | JSON array (see §3) |

`<project>` is a short slug for the topic cluster (e.g. `private-equity-dd-books`, `brand-strategy-books`). One project directory holds the txt/headings for **multiple books** in the same cluster. The `index.json` is the manifest.

## 2. Tool Selection

| Source type | Preferred tool | Fallback |
| --- | --- | --- |
| EPUB | `docling` skill, or `pandoc -f epub -t plain` | `epub2txt` |
| PDF (text-based) | `docling`, or `pdftotext -layout` | `pdfplumber` (Python) |
| PDF (scanned / image) | `docling` with OCR enabled | `ocrmypdf` then `pdftotext` |
| AZW3 / MOBI | Convert to EPUB first via Calibre `ebook-convert`, then EPUB flow | (no direct tool) |
| Long article / web page | `pandoc -f html -t plain` or copy-paste | manual |
| `.docx` | `pandoc -f docx -t plain` | (none) |

`book-collector` and `ebook-finder` skills know where Noah's local books live and can help locate the source file.

## 3. `index.json` Contract

The index.json sits at the project root and lists every book in the cluster. **Append, do not overwrite** when adding a new book.

```json
[
  {
    "slug": "book1-comprehensive",
    "path": "${HOME}/Downloads/<example-book>.epub",
    "chars": 350112,
    "headings": 1065,
    "sample": "<first 600-1500 chars of the book — used by L1 to confirm content matches title>"
  },
  {
    "slug": "book2-financial",
    "path": "...",
    "chars": 147449,
    "headings": 200,
    "sample": "..."
  }
]
```

Field rules:

- `slug`: stable identifier, lowercase, hyphen-separated. Used everywhere downstream (L2 frontmatter, L3 sources, L3.5 books_in_cluster).
- `path`: absolute path to the original source file, exactly as on disk.
- `chars`: total characters in `<slug>.txt`. Used by L1 to estimate reading scope.
- `headings`: count of lines in `<slug>-headings.md`. Used by quality gate.
- `sample`: first 600-1500 chars verbatim. **Do not summarize.** This is for L1 disambiguation.

Reference sample: `${SCRATCH_PATH}/private-equity-dd-books/index.json`.

## 4. `<slug>-headings.md` Format

One heading per line, prefix `- ` (markdown list). Preserve hierarchy by indentation (2 spaces per level) when the source has it; otherwise keep flat. Preserve order.

Example:

```
- 引言
- 第一章 投资的方法论
  - 一、明确投资的大方向
  - 二、投资的逻辑
- 第二章 投资的思考框架
  - 一、第一性原理
  - 二、商业模式
```

Reference sample: `${SCRATCH_PATH}/private-equity-dd-books/book3-pe-handbook-headings.md`.

If the source has no headings (rare; usually a poorly-structured PDF), produce a synthetic heading every 1-2 pages: `- Section 1 (chars 0-3500)`, etc. Flag this in the L2 reading-note.

## 5. Quality Gates (L0)

The extraction is considered complete only if **all** of these pass:

- [ ] `<slug>.txt` exists and `chars > 50_000` for books (or `> 5_000` for articles).
- [ ] `<slug>-headings.md` exists and contains `≥ chapter_count` lines (intuitive count — a book with 12 chapters should have ≥ 12 lines).
- [ ] `index.json` is valid JSON and includes the new book's entry with all 5 fields populated.
- [ ] The sample field actually contains text from the source (not error messages, not Calibre metadata).

If a gate fails, fix or escalate to Noah. Do not proceed to L1.

## 6. What Does NOT Belong at L0

- Summaries. L0 is faithful extract only.
- Frontmatter, tags, classification. Those are L2 concerns.
- Removing front matter / TOC / copyright pages from the source. Keep them — L1 will skip them via the relevance gate.
- Writing to the Obsidian vault. L0 artifacts stay in `_scratch/`.

## 7. Multiple Books in One Project (cluster ingest)

When Noah hands over 3-5 books at once (e.g. a cluster on a topic), batch them:

```
_scratch/<project>/
├── book1-<slug1>.txt
├── book1-<slug1>-headings.md
├── book2-<slug2>.txt
├── book2-<slug2>-headings.md
├── ...
└── index.json   ← contains entries for all books
```

The PE DD scratch (`${SCRATCH_PATH}/private-equity-dd-books/`) is the reference shape.

## 8. Symbol Glossary

- `<slug>`: short stable id like `book3-pe-handbook`
- `<project>`: cluster slug like `private-equity-dd-books`
- `<heading-anchor>`: a way to reference a specific heading line — use either `§章节名` (when title is unique) or `(line N in <slug>-headings.md)` for ambiguous cases.

## 9. After L0 Completes

Hand the artifacts to L1 (`20-l1-question-match.md`). Do not pass directly to L2 — the RQ-match gate is mandatory and skipping it leads to unfocused reading.
