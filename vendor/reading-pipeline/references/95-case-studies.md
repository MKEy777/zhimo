# 95 — Case Studies

Three clusters that were processed end-to-end through this pipeline. Use as **gold standard reference** when producing new outputs — agents should pattern-match what their output looks like against these examples.

All three were produced 2026-05-14 (the same day this skill was completed), so they reflect the pipeline's intended behavior precisely.

---

## Case 1 — Strategy Thinking Cluster (战略思维)

**Cluster topic**: Strategy thinking — industry analysis, company-level competitive advantage, strategy definition, system structure.

**Books** (4):
- Porter, *Competitive Strategy* (1980) — industry analysis baseline
- Porter, *Competitive Advantage* (1985) — company-level activities
- Rumelt, *Good Strategy / Bad Strategy* (2011) — strategy essence
- Meadows, *Thinking in Systems* (2008) — orthogonal systems-dynamics lens

**Output produced**:
- 4 L2 reading-notes (one per book)
- 6 L3 wiki-concepts (Five Forces, Value Chain, Kernel of Strategy, Bad Strategy 4 Signatures, Leverage Point, Feedback Loops)
- 1 L3.5 cross-book-synthesis
- 4 old raw cards marked superseded

### Key patterns this case demonstrates

**1. Authority Matrix discipline** — the L3.5 §2 has 13 rows, one per sub-topic, clearly stating which book is primary for each. Example:

| Sub-topic | Primary | Secondary | Note |
| --- | --- | --- | --- |
| Industry structure analysis | Porter 1980 §1 (Five Forces) | — | No replacement; baseline |
| Strategy essence / truthiness check | Rumelt §Kernel + §Bad Strategy | — | Rumelt redefined "strategy" |
| Leverage point identification | **Meadows §12 levels + Rumelt §6 (both primary)** | — | Double primary, see merged L3 |

**2. Multi-source concept page** — `Leverage Point` is a true two-source concept, with explicit `Divergences` table:

| 维度 | Rumelt 视角 | Meadows 视角 | 综合判断 |
| --- | --- | --- | --- |
| 杠杆点来源 | 预判 / 洞察 / 设计 | 系统结构 12 层 | **互补**: Rumelt 偏"找机会",Meadows 偏"看系统结构" |
| 适用对象 | 公司战略 / 竞争位置 | 任何复杂系统 | Rumelt 范围窄但深,Meadows 范围广 |
| 找杠杆的方法 | 主要靠 outside-in 行业洞察 | 12 层清单 + 反馈环识别 | 两者结合最强 |
| 效力排序 | 隐含但不显式 | 12 层从弱到强显式 | Meadows 提供 Rumelt 缺失的"分层" |

This is the prototype of how multi-source concepts should look. **Do not flatten**.

**3. Differential Value section** — each L2 explicitly compares to already-read cluster books. Example from Rumelt L2 §6:

> Compared to Porter (1980, 1985):
> 1. Returns to "what is strategy" first principles — Porter assumes you already know
> 2. Kernel is more universal than Five Forces / Value Chain (which need stable industry)
> 3. Negative-diagnostic framework (Bad Strategy 4) — Porter doesn't teach how to AVOID errors
> 4. Leverage-point thinking — Porter emphasizes building broad advantage, Rumelt emphasizes concentrating

No "this book is a classic, very insightful" allowed.

### Reference paths
- L2: `${VAULT_PATH}/01_Raw/OpenClaw编译记录/2026-05-14-*-L2.md` (4 files)
- L3: `${VAULT_PATH}/02_Wiki/概念与模型/{Five Forces,Value Chain,Kernel of Strategy,Bad Strategy Four Signatures,Leverage Point,Feedback Loops}.md`
- L3.5: `${VAULT_PATH}/02_Wiki/书籍深度编译/战略思维-cross-book-synthesis.md`

---

## Case 2 — Thinking Method Cluster (思维方法)

**Cluster topic**: Structured thinking and writing — pyramid principle, MECE, SCQA, hypothesis-driven analysis.

**Books** (2):
- Minto, *The Pyramid Principle* (1987) — expression-side baseline
- Zhou Guoyuan, *McKinsey Structured Strategic Thinking* (2020) — thinking-side practical

**Output produced**:
- 2 L2 reading-notes
- 4 L3 wiki-concepts (Pyramid Principle, MECE, SCQA, Issue Tree)
- 1 L3.5 cross-book-synthesis
- 2 old raw cards superseded

### Key pattern this case demonstrates

**Dual-source concept evolution** — `Issue Tree` is the prototype of "concept evolves between sources":

The page contains:
- Source 1 (Minto): classic Issue Tree where leaves are sub-questions
- Source 2 (Zhou): evolved to Hypothesis Tree where leaves are testable hypotheses
- **Divergence table** captures the trade-off (Issue = academic completeness, Hypothesis = business speed)
- **Synthesis** picks: "Business default = Hypothesis Tree (Zhou). Academic default = Issue Tree (Minto)."

This is how concept evolution should be captured — not as two separate pages, but as one page with the evolution made explicit.

**MECE was treated similarly** (dual-source):
- Minto: expression-side constraint (output discipline)
- Zhou: thinking-side tool (input maneuver — slicing dimensions matter most)
- Synthesis: "Use Zhou for slicing, use Minto as self-check before shipping"

### Reference paths
- L2: `${VAULT_PATH}/01_Raw/OpenClaw编译记录/2026-05-14-{金字塔原理-minto,麦肯锡结构化战略思维-zhou}-L2.md`
- L3: `${VAULT_PATH}/02_Wiki/概念与模型/{Pyramid Principle,MECE,SCQA,Issue Tree}.md`
- L3.5: `${VAULT_PATH}/02_Wiki/书籍深度编译/思维方法-cross-book-synthesis.md`

---

## Case 3 — Quant Investing Bible Cluster (量化圣经)

**Cluster topic**: Modern quantitative investing pipeline — front-end ML + back-end portfolio construction.

**Books** (2):
- Grinold & Kahn, *Active Portfolio Management* (1999, 2ed) — active management theory
- López de Prado, *Advances in Financial Machine Learning* (2018) — ML pipeline + leakage prevention

**Output produced**:
- 2 L2 reading-notes
- 4 L3 wiki-concepts (Fundamental Law of Active Management, Triple-Barrier Labeling, Meta-Labeling, Purged Embargoed Cross-Validation)
- 1 L3.5 cross-book-synthesis
- 2 old raw cards superseded

### Key patterns this case demonstrates

**1. Pipeline-style L3.5 §5 Integrated Architecture**:

```
Step 1: Data (Lopez de Prado §2) — Information-Driven Bars
Step 2: Features (Lopez de Prado §5) — Fractional Differentiation
Step 3: Labels (Lopez de Prado §3) — Triple-Barrier Method
Step 4: Sample weights (Lopez de Prado §4)
Step 5: Training + CV (Lopez de Prado §7) — Purged + Embargoed CV
Step 6: Signal enhancement (Lopez de Prado §3) — Meta-Labeling
Step 7: Signal evaluation (Grinold/Kahn §4-6) — IC / IR / Fundamental Law
Step 8: Alpha refinement (Grinold/Kahn §10) — refined_alpha = vol × IC × z
Step 9: Portfolio construction (Grinold/Kahn §14) — MV with active constraints
Step 10: Backtest (Lopez de Prado §CPCV)
Step 11: Performance attribution (Grinold/Kahn §17)
```

This is **how to integrate two non-overlapping books into one workflow**. The Divergence section makes it explicit: "前端用 Lopez de Prado,后端用 Grinold/Kahn — 不是替代,是互补".

**2. Quantitative concept pages handle formulas honestly**:

`Fundamental Law of Active Management.md` includes:
- The equation `IR = IC × √N` displayed
- Typical IC values (0.03-0.08 for valid factors)
- Typical IR thresholds (>0.5 excellent, >1.0 rare)
- The "effective N" caveat about correlated bets

LLM-generated quant content should always include the actual formulas + thresholds, not just verbal descriptions.

**3. Bridging eras** — the Synthesis section in Fundamental Law L3 says:
> Fundamental Law is the 1999 lens. Modern (Lopez de Prado, 2018) quant assumes alpha is harder to find and emphasizes ML pipeline / leakage prevention. The two are not replacements — they're complementary stages of a modern pipeline.

This is how 20-year-apart books get integrated honestly.

### Reference paths
- L2: `${VAULT_PATH}/01_Raw/OpenClaw编译记录/2026-05-14-{active-portfolio-management-grinold-kahn,advances-in-financial-ml-lopez-de-prado}-L2.md`
- L3: `${VAULT_PATH}/02_Wiki/概念与模型/{Fundamental Law of Active Management,Triple-Barrier Labeling,Meta-Labeling,Purged Embargoed Cross-Validation}.md`
- L3.5: `${VAULT_PATH}/02_Wiki/书籍深度编译/量化圣经-cross-book-synthesis.md`

---

## What to extract from these cases

When producing new outputs, pattern-match against the above:

**L2 quality bar**: 5-8 KB per file, 9 sections all filled, Differential Value compares explicitly, Citations all anchored.

**L3 multi-source bar**: When a concept has ≥ 2 sources, the Divergence table has rows (not empty), Synthesis explicitly picks a stance (not "depends on context"), Source Detail expands each source.

**L3.5 Authority Matrix bar**: Every major sub-topic in the cluster has a row identifying primary source.

**L3.5 Divergences bar**: ≥ 1 honest divergence row. If you genuinely cannot find one in 2+ books, the cluster is either too narrow (books too similar) or too broad (books don't share a topic).

**End-of-run summary bar**: Specific file paths, specific counts (citations resolved N/M), explicit open decisions.

## When the case doesn't apply

- **Single-source domain**: only one book in a domain — L3.5 doesn't apply yet. Wait for the 2nd book.
- **Highly disagreeing sources**: when books actively contradict, the Synthesis must pick a stance, not enumerate views. Use Noah's domain context (5 RQs + battlefronts) to pick.
- **Tool-only books** (e.g. "How to use Obsidian"): often `archive_only`. They don't deserve L3.

## When to ask Noah instead of producing

- Synthesis decision is genuinely undecidable without his judgment → leave `status: draft` + flag
- Two existing L3 pages collide with a new candidate (could be merge-A, merge-B, or split) → ask
- CONTRADICTS happens at L3 merge → propose updated Synthesis but flag for review
- Cluster boundary unclear (does this new book belong here or start a new cluster?) → ask
