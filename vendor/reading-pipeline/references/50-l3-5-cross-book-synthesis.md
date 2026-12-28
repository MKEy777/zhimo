# 50 — L3.5 Cross-Book Synthesis

When a cluster of books on the same topic produces ≥ 3 concept pages, build a topic-level synthesis. This is **navigation + Authority Matrix + Divergences + Integration Protocol** — not concept content.

## 1. When to Build a L3.5 Page

Trigger any one:
- A cluster has ≥ 2 books and ≥ 3 derived L3 concept pages
- Noah explicitly requests `cluster topic synthesis for <topic>`
- A new book joins a topic that already has L3 concepts but no L3.5 — bootstrap the page during the merge

Do **NOT** build L3.5 when:
- Only 1 book in the cluster (premature)
- The "topic" is actually a single concept (use L3 page, not L3.5)
- The books don't share a coherent topic (e.g. "books I read last month" is not a topic)

## 2. L3.5 Page

- **Template**: `${VAULT_PATH}/${PATHS.TEMPLATES}/cross-book-synthesis模板.md`
- **Location**: `${VAULT_PATH}/${PATHS.L3_5_CROSS_BOOK}/<topic-slug>-cross-book-synthesis.md`
- **Type**: `topic-map`

The PE DD cluster's L3.5 will end up here: `02_Wiki/书籍深度编译/投资尽职调查-cross-book-synthesis.md` (migrated from the scratch artifact).

## 3. The Eight Mandatory Sections

### §1 Cross-Book Thesis

One sentence. The combined claim across the cluster. Not "this cluster covers X" — that's the topic name. The Thesis is the **answer** that the cluster gives.

Good: "尽调的本质是把信息不对称转化为可定价的风险——所有 5 本书的方法都为这个目标服务,但在'风险定价'的执行路径上各有侧重。"

Bad: "本 cluster 包含 5 本关于投资尽调的书。"

### §2 Source Authority Matrix

For every sub-topic in the cluster, identify primary / secondary / tertiary sources. **This is the lookup table** future agents use when searching for "the best treatment of X within this cluster."

| 子主题 | Primary book | Secondary | Tertiary | 备注 |
| --- | --- | --- | --- | --- |
| 投资 thesis | 丁敏 PE手册 第二章 | 戚威 投资逻辑 第一章 |  | 丁敏更体系化 |
| 财务尽调流程 | 周涛 财务尽调 全书 | 惠增强/路娜 第三部分 |  | 周涛侧重 QoE |
| 法律尽调 | 惠增强/路娜 第四部分 | 白皮书 §三 |  | 国内法律细节,需更新版本 |
| 估值 / 退出 | 戚威 第一章 §4-5 | 丁敏 第十六-十八章 |  |  |

This matrix is **the most useful artifact in L3.5** — when Noah wants to write about valuation, the matrix tells him which book to re-open.

### §3 Shared Principles

Cross-book Convergence. Each principle annotated with which books support it:

1. 投资 thesis 必须先于资料搜集 `(supported by: 丁敏, 戚威)`
2. 业务-财务-行业三角验证不可单点突破 `(supported by: 戚威, 周涛, 丁敏)`
3. 风险必须映射到交易动作 `(supported by: 丁敏, 戚威, 惠增强/路娜)`

If a "principle" is supported by only 1 book in the cluster, it's not a shared principle — move it to that book's L2 or to the relevant L3 concept page.

### §4 Divergences & Trade-offs

**The hardest and most important section.** Cross-book without divergences = books are too similar (why read multiple?) or the synthesis is dishonest (flattening).

| 维度 | Book A 主张 | Book B 主张 | 我的判断 |
| --- | --- | --- | --- |
| 财务尽调起点 | 周涛: 从经营实质入手 | 惠增强/路娜: 从合规检查入手 | 早期项目周涛路径,IPO 前惠增强/路娜路径 |
| 风险态度 | 丁敏: 极低风险, 避免致败投资 | 戚威: 风险是投资逻辑的输入参数 | 丁敏适合 PE buyout,戚威适合 growth |

Two-bucket structure within §4:
- **已确认的真实分歧**: where the books actually disagree and Synthesis has resolved Noah's position
- **待研究的疑似分歧**: where there may be tension but it's not yet investigated

### §5 Integrated Architecture

The combined methodology assembled from the cluster. Each module links to the L3 concept page that holds the content.

```markdown
### 5.1 Investment Thesis & Hypothesis
- 核心概念: [[02_Wiki/概念与模型/Investment Thesis Tree]]
- 主要来源: 丁敏, 戚威
- 操作要点: ...

### 5.2 Evidence Matrix & Red-Flag Gating
- 核心概念: [[02_Wiki/概念与模型/Evidence Matrix]], [[02_Wiki/概念与模型/Red-Flag Playbook]]
- 主要来源: 戚威, 周涛, 惠增强/路娜
- 操作要点: ...

### 5.3 ...
```

The Integrated Architecture is **what the L4 skill's `references/workflow.md` should mirror** — they should be structurally aligned.

### §6 Concept Index

Every L3 wiki-concept derived from this cluster. Forward links.

| 概念页 | Primary source | Synthesis 强度 |
| --- | --- | --- |
| [[02_Wiki/概念与模型/Evidence Matrix]] | 周涛 | high (3 sources, contradicting takes resolved) |
| [[02_Wiki/概念与模型/Investment Thesis Tree]] | 丁敏 | medium (2 sources, single perspective) |
| [[02_Wiki/概念与模型/Red-Flag Playbook]] | 戚威 | high |

**Backlinks**: each concept page's frontmatter should reference this L3.5 page (via `related_concepts` or a similar field).

### §7 Skill Index

Every L4 skill (Codex skill) derived from this cluster. Forward links to the Obsidian pointer card (not the Codex path).

- [[02_Wiki/方法与流程/private-equity-investment-dd]]

If the cluster has produced no skill yet, write "尚未派生 L4 skill — 待框架被频繁调用后再决策" and the conditions for promotion.

### §8 Books in Cluster

Single table with backlinks to L2 reading-notes:

| Book | L2 reading-note | Role | RQ matches | Differential value 摘要 |
| --- | --- | --- | --- | --- |
| 丁敏 PE 手册 | [[01_Raw/OpenClaw编译记录/2026-05-11-私募股权投资和尽职调查手册]] | primary | RQ-PE-thesis | 体系最完整,PE 视角最强 |
| 戚威 投资逻辑 | [[01_Raw/OpenClaw编译记录/2026-05-11-投资尽职调查]] | secondary | RQ-PE-thesis | 操作化最强,适合 growth equity |
| 周涛 财务尽调 | ... | primary (财务) | RQ-finance-DD | 财务深度第一 |

### §9 New-Book Integration Protocol

The **forward-looking** section — what happens when the 6th book joins this cluster. Three sub-sections:

**9.1 Entry criteria** (when does a new book belong here?):
- Topic aligns with §1 Cross-Book Thesis direction
- Covers ≥ 2 modules in §5 Integrated Architecture
- Interacts with ≥ 1 concept in §6 Concept Index

**9.2 Merge tag taxonomy** (each new contribution gets tagged):
- SUPPORTS: append to Shared Principles, update concept page Convergence
- REFINES: add new dimension / case to concept page
- CONTRADICTS: add row to §4 Divergences, rewrite affected Synthesis
- NEW (sub-aspect): add Source Detail in concept page §7
- NEW (concept): create new L3 concept page

**9.3 Skill upgrade triggers**:
- New framework covered by ≥ 2 books → strong candidate to add to existing skill's references
- New framework that overturns existing skill logic → Synthesis rewrite + skill SOP update

### §10 Integration History

Append-only log. One row per L3.5 update event.

| 日期 | 触发书 | 操作类型 | 影响概念 | Synthesis 改变? |
| --- | --- | --- | --- | --- |
| 2026-05-11 | initial cluster (5 books) | initial | all PE-DD concepts | initial |
| 2026-06-XX | <new book> | merge | Evidence Matrix, Red-Flag Playbook | yes (Synthesis rewritten) |

### §11 Open Questions

Questions the cluster collectively raises but doesn't answer. These are candidates for new RQ in `03_Areas/research-questions/`, or a "next book to read" indicator.

### §12 Boundaries of This Topic-Map

What this cluster does **not** cover. Prevents future agents from over-claiming. Example:

> 本 cluster 不覆盖: (1) 二级市场尽调 (主战场不同); (2) 跨境并购的境外法律细节; (3) 加密 / Web3 项目尽调.

## 4. Frontmatter Contract

```yaml
---
type: topic-map
reading_depth: L3.5
status: active
stage: arrange
domain: [strategy_research, investment_quant]
topic: "投资尽职调查"
books_in_cluster:
  - book: "book1-comprehensive"
    role: primary
  - book: "book2-financial"
    role: primary
  - book: "book3-pe-handbook"
    role: primary
  - book: "book4-investment-logic"
    role: secondary
  - book: "book5-whitepaper"
    role: tertiary
derived_concepts: ["Evidence Matrix", "Investment Thesis Tree", "Red-Flag Playbook"]
derived_skills: ["private-equity-investment-dd"]
created: "2026-05-11"
updated: "2026-05-14"
schema_ref: "_meta/reading-pipeline-schema.md#3-五层管道详细-spec"
tags:
  - type/topic-map
  - reading_depth/L3.5
retrieval_priority: P1
---
```

## 5. Quality Gates (L3.5)

- [ ] §4 Divergences has ≥ 1 row (no flattening allowed)
- [ ] §2 Authority Matrix covers every major sub-topic in the cluster
- [ ] §6 Concept Index forward links + L3 pages have backlinks
- [ ] §7 Skill Index forward links to pointer card (not Codex path)
- [ ] §8 Books table has all L2 reading-note backlinks
- [ ] §9 Integration Protocol exists (not just a placeholder)

## 6. L3.5 Failure Modes (don't do these)

- **Treating L3.5 as a long concept page**: copying L3 content into L3.5. L3.5 is **navigation + meta**, not concept content.
- **Single-source L3.5**: 1 book is not a cluster.
- **Flattening Divergences**: claiming "books agree" when they don't. The whole value is in the disagreements.
- **Stale Authority Matrix**: not updating when a new book changes the primary source for a sub-topic.
- **Forgetting backlinks**: §6 Concept Index pointing to L3 pages without the L3 pages pointing back.

## 7. Migration from Existing Scratch Artifacts

If a `_scratch/<project>/analysis/cross-book-synthesis-*.md` exists (like the PE DD cluster's `cross-book-synthesis-private-equity-dd-skill.md`):

1. Promote it to `02_Wiki/书籍深度编译/<topic>-cross-book-synthesis.md`
2. Restructure to the §1-§12 template
3. Build the Authority Matrix from scratch (the scratch artifact didn't have one)
4. Build the Divergences table from scratch (the scratch artifact mostly had Shared Principles only)
5. Cross-link to derived L3 concept pages (likely also needs creating)
6. Keep the scratch artifact as historical reference; add `superseded_by` to its frontmatter

## 8. After L3.5 Completes

- Update each L3 concept page's frontmatter to reference this L3.5
- Update L4 pointer card (if exists) to reference this L3.5 via `source_l3_5_synthesis`
- Update `_meta/reading-index.md` with the topic-map entry
- Log to `_meta/knowledge-change-log.md` if the synthesis represents a significant cluster milestone

## 9. Reference Quality Bar

A high-quality L3.5 page lets a stranger to the cluster, in 5 minutes, learn:
- What the cluster collectively claims
- Which book to read first if they have time for only one
- Where the books disagree and what Noah's resolved position is
- Which concepts and skills the cluster has produced
- What's missing — questions still open
