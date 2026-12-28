---
name: book-explain
description: Distill local books into sourced knowledge packs, explain a book's arguments, and compare viewpoints across books. Use when the user asks to OCR scanned books, 蒸馏书籍, 讲解书籍, 跨书观点分析, or compare claims across titles in this workspace.
---

# Book explain and cross-book comparison

Use the local pipeline. Do not reconstruct book content from training memory when `work/<slug>/book.md` exists.

Follow the full chain: L0 extract → L1 match → L2 reading note → L3 wiki concept → L3.5 cross-book synthesis. Also read `.cursor/skills/reading-pipeline/SKILL.md` when writing L2/L3/L3.5 pages.

## Paths

- Sources: `books/`
- Extracted text: `work/<slug>/book.md`
- Distill brief: `work/<slug>/DISTILL.md`
- L0: `work/scratch/political-economy/`
- L1: `work/<slug>/relevance.json`
- Pack: `output/<slug>/pack.json`
- Explanation: `output/<slug>/explain.md`
- L2: `wiki/01_Raw/reading-notes/`
- L3: `wiki/02_Wiki/concepts/`
- L3.5: `wiki/02_Wiki/cross-book/`
- Cross-book draft: `output/cross-book/COMPARE.md`

Activate the venv first: `.venv\Scripts\python.exe`

## Ingest

1. Put each book in `books/` as a file or a folder. Folders may contain EPUB, PDF, HTML, MOBI, and AZW3 together.
2. Run `.venv\Scripts\python.exe -m pipeline doctor`
3. Run `.venv\Scripts\python.exe -m pipeline wiki-init`
4. Run `.venv\Scripts\python.exe -m pipeline inspect` and check the chosen source for each title.
5. Run `.venv\Scripts\python.exe -m pipeline extract --book <slug>` then `prepare --book <slug>`
6. If a PDF is a scan or has a garbled hidden text layer, extract with `--force-ocr`.
7. Scanned-page OCR uses DTMaaS `qwen3.8-flash`. Do not start a full-book API OCR unless the user asks.

Source priority: cleaned HTML, then EPUB, then text-layer PDF, then scanned PDF OCR. MOBI/AZW3 are used when no better source exists.

Extract engines:

- HTML: local cleaner, Pandoc fallback
- EPUB: local extractor, book-to-skill fallback, Pandoc fallback
- MOBI/AZW3: Pandoc, Calibre fallback
- Text PDF: Docling with `models/docling`, PyMuPDF fallback
- Scanned PDF: DTMaaS `qwen3.8-flash`

Scanned pages become Markdown with `<!-- page: N -->` anchors. Footnotes stay as `> 脚注:`.

## Distill one book

Read `work/<slug>/DISTILL.md`, `work/<slug>/relevance.json`, then the chunks in order.

Follow `docs/distill-conventions.md`. The worked sample is `output/01_马克思_政治经济学批判_序言与导言/pack.json` and `wiki/01_Raw/reading-notes/2026-12-27-01_马克思_政治经济学批判_序言与导言-L2.md`.

Write `output/<slug>/pack.json`:

- `overview`: the book's problem, thesis, and argument path
- `claims[]`: `id`, `topic`, `proposition`, `premises`, `argument`, `scope`, `counter`, `voice`, `anchors`
- `voice`: `author`, `reported`, or `gloss`
- each claim needs at least one anchor (`page` or `chapter`)
- each anchor needs a `quote` of at most 100 characters that appears in `book.md`
- `status`: `ready` only after every claim is anchored

Also write `output/<slug>/explain.md` for a human reader:

1. 这本书要回答什么问题
2. 核心命题与前提
3. 论证如何推进
4. 关键概念
5. 作者自己承认的限制
6. 阅读时容易误读的地方

Fill the L2 note under `wiki/01_Raw/reading-notes/` from the reading-pipeline template. Promote reusable concepts to L3 pages in `wiki/02_Wiki/concepts/`. Each L3 page needs Convergence, Divergence, and Synthesis.

Then run `.venv\Scripts\python.exe -m pipeline validate`

## Search and verify

Start at [the reading index](../../../wiki/index.md). Run these commands from the project root. Default search uses `qmd query` with keyword and vector retrieval, query expansion, and reranking. Use `--lex` for a known term or short quote.

```powershell
.\.venv\Scripts\python.exe -m pipeline search "工资为什么跟不上生产率"
.\.venv\Scripts\python.exe -m pipeline search --lex "社会必要劳动时间"
```

Use the integrated reader and its chapters (`reader`) for context, then the concept and synthesis pages (`wiki`). Verify the passage and its speaker in `work/<slug>/book.md` (`books`). For a claim spanning books, use [political-economy-crosscheck](../political-economy-crosscheck/SKILL.md).

After changing indexed material, run `.\.venv\Scripts\python.exe -m pipeline qmd-index --embed` to update text and vectors. Plain `qmd-index` updates text only. The reader collection excludes `reader/_meta/`.

## Compare books

Only compare packs with `status=ready`.

1. Run `.venv\Scripts\python.exe -m pipeline cross`
2. Open `output/cross-book/COMPARE.md`
3. For each shared topic, reopen the cited pages and label the relation: 支持 / 修正 / 矛盾 / 扩展
4. Keep disagreements. Do not force a synthesis that the sources do not support.
5. Write the finished comparison to `output/cross-book/analysis.md` and update `wiki/02_Wiki/cross-book/`

If two books use the same word for different concepts, split the topic instead of merging them.

## Copyright

Keep full text in `work/`. In explanations and packs, cite anchors and short quotes only.
