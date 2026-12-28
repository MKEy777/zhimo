# 20 — L1 Question Match

The RQ-driven focus gate. Decides whether to deep-read, targeted-read, skim, or skip — and if reading, which chapters earn deep attention.

This is the most important gate in the pipeline. **Most failed reads fail because they skipped this step.**

## 1. Inputs

- `<slug>-headings.md` from L0
- `<slug>.txt` (sampled, not full read) for ambiguous heading semantics
- All files in `${VAULT_PATH}/${PATHS.RESEARCH_QUESTIONS}/` (the 5 RQ documents)
- The user's `battlefronts` from `config.yaml` (broad work areas, each with keywords). Example shape:
  ```yaml
  battlefronts:
    - id: research
      label: "Research / analysis work"
      keywords: ["analysis", "research", "study"]
    - id: investing
      label: "Investing / portfolio decisions"
      keywords: ["portfolio", "factor", "alpha"]
  ```

## 2. Output Contract

A single file: `${SCRATCH_PATH}/<project>/<slug>-relevance.json`

```json
{
  "book": "<slug>",
  "scanned_at": "YYYY-MM-DDTHH:MM:SS",
  "rq_matches": [
    {
      "rq_id": "RQ1-example-growth",
      "rq_text": "How does the user's project find its next growth curve?",
      "chapters": ["§Chapter 3", "§Chapter 5 §3"],
      "score": 0.78,
      "reason": "§3 directly discusses category-selection criteria; §5 §3 provides verification metrics + comparable cases."
    },
    {
      "rq_id": "RQ4-brand-strategy",
      "rq_text": "...",
      "chapters": ["§第二章"],
      "score": 0.62,
      "reason": "..."
    }
  ],
  "battlefront_matches": ["商业研究"],
  "domain_matches": ["strategy_management"],
  "recommended_depth": "L2-full",
  "skip_chapters": ["§前言", "§致谢", "§参考文献", "§版权页"],
  "depth_rationale": "3 RQ 命中,跨 4 章,内容均不在 skip 列表中 → 全书深读"
}
```

## 3. Depth Decision Rules

| Match profile | `recommended_depth` | What to do at L2 |
| --- | --- | --- |
| ≥ 3 RQ hits, spans multiple chapters | `L2-full` | Read entire book; produce full L2 reading-note |
| 1-2 RQ hits, concentrated in specific chapters | `L2-targeted` | Read only matched chapters + their immediate context; L2 reading-note covers only those |
| Weak / fuzzy RQ relevance (score < 0.4), but battlefront or domain matches | `L2-skim` | Read intro + table of contents + 1 representative chapter. L2 reading-note is shorter (basic info + 1-2 frameworks max) |
| No RQ match, no battlefront match | `skip` | Do not create L2. Log to `99_Archive/reading-skipped/<date>-<slug>.md` with reason |

Edge case: if Noah explicitly says `--force-full`, treat as `L2-full` regardless. But log the override in the relevance.json `depth_rationale`.

## 4. Scoring Heuristic

For each RQ, compute a relevance score in [0, 1]:

1. **Lexical match** (40%): how many headings contain words from the RQ text or its key concepts. Use semantic similarity, not literal substring.
2. **Conceptual match** (40%): based on the sample text, does the book actually discuss the topic of the RQ at depth (not just mention).
3. **Recency / context fit** (20%): does the RQ have an open thread that this book could close? (Higher if RQ has been the topic of recent project work; check `04_Projects/` for project notes referencing the RQ.)

Don't be precious about the exact formula — the goal is the depth decision, not a published metric.

## 5. `skip_chapters` List

Always populate. Common candidates:

- 前言 / Foreword
- 致谢 / Acknowledgments
- 版权页 / Copyright
- 参考文献 / References
- 索引 / Index
- 作者简介 / About the Author
- 任何明显的 marketing 内容（"特别鸣谢", "推荐序"）

Less obvious candidates (book-specific):

- Repeated case studies that don't connect to RQ
- Industry overview chapters when Noah already has a separate industry note

The `skip_chapters` list goes into the L2 reading prompt as "do not deep-read these."

## 6. Cluster Awareness

If `<project>/index.json` already contains other books, check whether the new book is **in the same cluster**:

- Same `domain_matches`?
- Same set of `rq_matches`?
- High overlap of headings semantically?

If yes:
- Set `cluster_topic: "<existing-topic-slug>"` in relevance.json
- Flag for L3.5 incremental update (see `70-new-book-merger.md`)

If no — fresh standalone book in this project — proceed normally.

## 7. After L1 Completes

Hand `relevance.json` to L2. The L2 prompt **must** include:

- `recommended_depth`
- List of `chapters` to focus on
- `skip_chapters` to ignore
- Cluster info (existing-topic vs new)

L2 without L1's relevance.json is unfocused and produces low-quality reading-notes.

## 8. Quality Gates (L1)

- [ ] `relevance.json` is valid JSON.
- [ ] At least one of `rq_matches[]` or `battlefront_matches[]` is non-empty, OR `recommended_depth` is `skip`.
- [ ] `skip_chapters[]` is populated (at minimum: 前言, 版权, 致谢, 参考文献 if present in headings).
- [ ] `depth_rationale` explains the decision in one sentence.

If `recommended_depth == "skip"` and Noah hasn't overridden:
- Write the relevance.json
- Write a stub at `01_Raw/reading-skipped/<date>-<slug>.md` with the reason
- Stop. Do not proceed to L2.

## 9. What L1 Does NOT Do

- It does not read the book in full. It scans headings + sample text.
- It does not extract frameworks. That's L2.
- It does not write to Obsidian vault. The relevance.json stays in `_scratch/`.
- It does not decide whether to create concepts or skills. Those are L2 (`Distillation Recommendation`) and L4 (`book2skill 合并建议`) concerns.

## 10. Reference Implementation

When Noah has the 5-book PE DD scratch, the L1 step would have produced:

```json
// Hypothetical book3-pe-handbook-relevance.json
{
  "book": "book3-pe-handbook",
  "rq_matches": [
    {"rq_id": "RQ?", "chapters": ["§第一章", "§第十一章"], "score": 0.8, "reason": "投资方法论与尽调报告骨架"}
  ],
  "battlefront_matches": ["商业研究", "量化投资"],
  "domain_matches": ["strategy_management", "investment_quant"],
  "recommended_depth": "L2-full",
  "skip_chapters": ["手册起源", "知乎专栏链接", "封底"],
  "cluster_topic": "private-equity-dd-books",
  "depth_rationale": "覆盖 PE 方法论 + 尽调报告全骨架,与 RQ 高度相关,且其余 4 本属同一 cluster"
}
```

The 5 PE books were ingested without L1 (the gate was added retroactively). New books from 2026-05-14 onward must go through L1.
