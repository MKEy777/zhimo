---
title: "Reading Pipeline Schema (5-Layer)"
type: governance
status: active
stage: arrange
domain: knowledge_ops
created: 2026-05-14
updated: 2026-05-14
supersedes_partial:
  - "02_Wiki/方法与流程/OpenClaw深度阅读编译流程.md"
companion_docs:
  - "_meta/knowledge-classification-schema.md"
  - "02_Wiki/方法与流程/Raw-Wiki-Schema与GAP融合模型.md"
  - "02_Wiki/书籍深度编译/01_book2skill合并建议.md"
tags:
  - type/governance
  - system/reading-pipeline
  - retrieval/P0
retrieval_priority: P0
---

# Reading Pipeline Schema — 5 层书籍蒸馏框架

本文档是 Noah 本地阅读 / 蒸馏 / 沉淀 / 调用整套流程的 **source of truth**。所有 reading 相关的 skill、模板、SOP、回流脚本都必须与本 schema 一致。当本文档与现存任何 reading 文档冲突时，以本文档为准（并把冲突文档加入 `supersedes_partial` 列表）。

## 1. 设计目标

| 目标 | 含义 |
| --- | --- |
| 蒸馏可执行 | 一本书结束后，必须产出**可调用**的概念页或 skill，不是被动收藏 |
| 求同存异 | 多本书合并时，**显式记录差异和张力**，不抹平 |
| 复利 | 第 N+1 本书加入时，知识库**增量更新**而非全量重写 |
| RQ 驱动 | 用 5 大 research-questions 做"聚焦器"，避免泛读 |
| 概念可检索 | 沉淀产物必须能被未来 agent 在**非该书原语境**下调用 |
| Source 可追溯 | 每条蒸馏命题必须挂回原书 heading anchor |

## 2. 与既有顶层模型的对齐

| Karpathy 三层 | GAP 工作流 | 本 schema 五层 | 主要落点 |
| --- | --- | --- | --- |
| Raw | Grasp | **L0 Raw Extract** | `_scratch/<project>/` (不进 vault) |
| Raw | Grasp | **L1 Question Match** | `_scratch/<project>/relevance.json` |
| Wiki | Arrange | **L2 Single-Book Distillation** | `01_Raw/OpenClaw编译记录/` (reading-note) |
| Wiki | Arrange | **L3 Concept Aggregation** | `02_Wiki/概念与模型/<concept>.md` (wiki-concept) |
| Schema | Workflow | **L4 Method / Skill** | `${CODEX_SKILLS_PATH}/<slug>/` + `02_Wiki/方法与流程/<slug>.md` (skill-pointer) |

**关键规则**：L0/L1 是 scratch 层、L2 是 raw 层、L3 是 wiki 层、L4 是 schema 层。**降级写入是违规**（例如把方法论写到 raw、把 raw 写到 wiki）。

## 3. 五层管道详细 spec

### L0 — Raw Extract（原文抽取）

**输入**：epub / pdf / azw3 / mobi / 微信公众号 / 长 PDF / 网页长文。

**产物**：
- `_scratch/<project>/<book-slug>.txt`（全文文本）
- `_scratch/<project>/<book-slug>-headings.md`（章节大纲，每条带行号 anchor）
- `_scratch/<project>/index.json`（`slug` / `path` / `chars` / `headings` / `sample` 字段，参考 `${SCRATCH_PATH}/private-equity-dd-books/index.json` 现存样本）

**性质**：deterministic script。允许工具：`docling`、`book-collector`、`ebook-finder`、外部 `pandoc` / `pdftotext`。

**禁止**：
- L0 产物不进 vault（包括不进 `01_Raw`）
- L0 不做任何蒸馏判断，只做 faithful 抽取

**完成条件**：`index.json` lint 通过；headings 数 ≥ 章节数；文本 chars > 阈值（书 > 50KB，文章 > 5KB）。

### L1 — Question Match（问题匹配，RQ 聚焦器）

**输入**：`<book-slug>-headings.md` + `03_Areas/research-questions/*.md` + 4 大主战场标签（量化 / 商业研究 / AI Agent / 小红书）。

**产物**：`_scratch/<project>/<book-slug>-relevance.json`

```json
{
  "book": "<book-slug>",
  "rq_matches": [
    {"rq_id": "RQ1-vijim-second-curve", "chapters": ["§3.2", "§5"], "score": 0.78, "reason": "..."},
    {"rq_id": "RQ4-brand-strategy", "chapters": ["§2"], "score": 0.62, "reason": "..."}
  ],
  "domain_matches": ["strategy_management"],
  "recommended_depth": "L2-full" | "L2-targeted" | "L2-skim" | "skip",
  "skip_chapters": ["§1 前言", "§8 致谢"]
}
```

**性质**：LLM judgment + 章节标题语义匹配。

**判定规则**：
- `L2-full`：≥ 3 个 RQ 命中、跨多章 → 全书深读
- `L2-targeted`：1-2 RQ 命中、聚集少数章节 → 只深读命中章节
- `L2-skim`：弱命中 → 只做基本信息卡，不做 framework 抽取
- `skip`：无 RQ 命中 → 进 `99_Archive/reading-skipped/` 留档

**禁止**：跳过 L1 直接 L2 全书蒸馏（除非用户显式覆盖 `--force-full`）。

### L2 — Single-Book Distillation（单书蒸馏）

**输入**：L0 文本 + L1 relevance.json。

**产物**：`01_Raw/OpenClaw编译记录/<date>-<slug>.md`（type: `reading-note`，frontmatter `reading_depth: L2`）。

**强制 section**（按顺序）：

1. **Reader Problem Brief** — Reader / role、Reading goal、Core question、Desired output、Success criterion
2. **Whole-Book Thesis** — 一句话作者主张
3. **Argument Spine** — 编号列出作者论证链
4. **Reusable Frameworks** — **每个 framework 用 H3 命名**（如 `### Evidence Matrix`），下面是要素 + Operational form。这是 L3 概念抽取的源头，命名必须精确
5. **Citations** — *每个 framework* 后挂 `(source: §章节 / heading-line-anchor)`，否则视为未完成
6. **Differential Value** — 本书相对于 [已读书清单] 的独特价值（比较性论述，禁止抽象赞美）
7. **Boundaries / Critique** — 本书不适用场景、作者偏见、需交叉验证的部分
8. **Useful Skill Contributions** — 本书贡献到哪个/哪些 L4 skill 的哪些 module
9. **Distillation Recommendation** — 一个明确动作：
    - `extract_new_concept: [concept1, concept2]`（推到 L3）
    - `merge_into_concept: [existing-concept]`（追加到现存 L3 概念页）
    - `extract_new_skill: <slug>`（推到 L4，新建 skill）
    - `merge_into_skill: <slug>`（推到 L4，扩展现存 skill）
    - `archive_only`（仅留档，不晋升）

**Frontmatter 必需字段**：
```yaml
type: reading-note
reading_depth: L2
source_book: "<slug>"
source_path: "${HOME}/Downloads/<source-filename>"
rq_matches: ["RQ1-vijim-second-curve", ...]
differential_value_filled: true
citations_resolved: true
concepts_to_promote: ["Evidence Matrix", "P0/P1/P2 Red-Flag Gating"]
skill_target: "private-equity-investment-dd" | null
```

**禁止**：
- `concepts` 字段写命名实体（人名 / 工具名 / Noah / SKILL 等）——必须是抽象方法 / 框架名
- 缺 Citations 但 `citations_resolved: true`——质量门会拒
- 缺 Differential Value 部分（哪怕只有一本书在读，也要明确"本书是该主题的开篇基准"）

### L3 — Concept Aggregation（跨书概念聚合）

**输入**：一个或多个 L2 的 `concepts_to_promote` 字段。

**产物**：`02_Wiki/概念与模型/<concept-name>.md`（type: `wiki-concept`）。

**强制 section**：

1. **Frontmatter sources[]** — 至少 1 个 source；多个 source 时按时间或 authority 排序
2. **Convergence (共识)** — 多 source 一致的部分
3. **Divergence / Trade-offs (分歧)** — 多 source 显式冲突。即使只有 1 个 source 也必须存在（写"目前单一来源，待补"）
4. **My Synthesis (我的综合判断)** — Noah 的判断。这是**该页存在的核心理由**。空 = 该页不应存在
5. **Operational Form (可执行形式)** — SOP / 步骤 / 决策表
6. **Triggers (调用场景)** — 关键词 + 场景描述。这是 agent 在**非该书原语境下**调用的语义钩子
7. **Related Concepts** — 双向链接到其他 wiki-concept

**Frontmatter 必需字段**：
```yaml
type: wiki-concept
concept: "Evidence Matrix"
aliases: ["证据矩阵", "claim-evidence-source 链"]
domain: [strategy_research, knowledge_ops]
sources:
  - book: book3-pe-handbook
    section: §第十一章
    take: "..."
  - book: book4-investment-logic
    section: §第七章
    take: "..."
related_concepts: ["Red-Flag Playbook", "Investment Thesis Tree"]
used_by_skills: ["private-equity-investment-dd"]
contradictions: []
last_redistilled: 2026-05-14
```

**唯一性强制**：创建新 L3 前，必须 grep `02_Wiki/概念与模型/` + 全 vault 内的 `concept:` 和 `aliases:` 字段。若同名或 alias 命中 → 改为 `merge_into_concept`，不要创建分叉。

### L3.5 — Cross-Book Synthesis（跨书综合，可选派生品）

**何时建**：
- 多本书的 cluster 形成一个**主题（topic）** 而非单个 concept
- 例：PE 尽调 5 本书 → `投资尽职调查` 主题，而不只是 `Evidence Matrix` 一个概念

**产物**：`02_Wiki/书籍深度编译/<topic>-cross-book-synthesis.md`（type: `topic-map`）。

**强制 section**：
1. **Cross-Book Thesis** — 多书合并后的总主张
2. **Source Authority Matrix** — 每个子主题谁是 primary / secondary / tertiary
3. **Shared Principles (共识)**
4. **Divergences & Trade-offs (分歧)** — **禁止抹平**
5. **Integrated Architecture** — 综合方法论结构
6. **Concept Index** — 列出从本 cluster 派生的所有 wiki-concept 页（双向链接）
7. **Skill Index** — 列出从本 cluster 派生的所有 skill（双向链接到 `02_Wiki/方法与流程/<slug>.md`）
8. **New-Book Integration Protocol** — 下一本同主题书加入时的判定规则（SUPPORTS / REFINES / CONTRADICTS / NEW 四类 tag）

**禁止**：把 L3.5 当 L3——L3.5 是 topic-level navigation，不是单个 concept。

### L4 — Method / Skill（方法 / 技能）

**何时建**：
- 一组 L3 概念 + L2 蒸馏可以**直接驱动一个可重复任务**（写报告、做分析、回答某类问题）
- 决策树（来自 `02_Wiki/书籍深度编译/01_book2skill合并建议.md`）：
  - 框架被**频繁调用** + **现存 skill 无法覆盖** → 新建 skill
  - 否则 → 合并到现存 skill 的 reference

**产物**（双产物）：
1. **真身**：`${CODEX_SKILLS_PATH}/<slug>/SKILL.md` + `references/*.md`
2. **指针卡**：`02_Wiki/方法与流程/<slug>.md`（type: `method`，状态 frontmatter `skill_kind: codex-skill-pointer`，主体仅指针 + Triggers + Source concepts）

**指针卡作用**：让 Obsidian 端 agent 检索"方法"时能看到这个 skill 存在；用户不再需要打开 codex skill 目录确认有什么 skill。

**Frontmatter 必需字段（指针卡）**：
```yaml
type: method
skill_kind: codex-skill-pointer
codex_skill_path: "${CODEX_SKILLS_PATH}/<slug>/SKILL.md"
source_concepts: ["Evidence Matrix", "Red-Flag Playbook"]
source_books_topic: "投资尽职调查"
domain: [strategy_research]
triggers: ["关键词1", "场景描述2"]
```

## 4. 决策矩阵：L2 → L3 → L4 晋升路径

```
L2 reading-note
  │
  ├── Distillation Recommendation == archive_only ──► 停在 L2
  │
  ├── extract_new_concept                            ──► 新建 L3 wiki-concept
  │     (前置: grep 唯一性、aliases 检查)
  │
  ├── merge_into_concept                             ──► 在现存 L3 page 加 source 条目
  │     (更新 Convergence / Divergence / Synthesis)
  │
  ├── extract_new_skill                              ──► 新建 L4 codex skill + 指针卡
  │     (前置: 该方法被多本书或多场景调用)
  │
  └── merge_into_skill                               ──► 把新 reference 加进现存 skill
        (更新 SKILL.md + references/)
```

## 5. 新书加入协议（Incremental Update）

加新书时**严禁全量重跑**。流程：

1. 跑 L0 + L1
2. 跑 L2，产出 reading-note
3. 对 L2 的 `concepts_to_promote` 每一项：
   - grep `02_Wiki/概念与模型/` + 同义词
   - 已存在 → 在该 L3 页加 `sources[]` 条目，分类标签写在 Divergence 区:
     - **SUPPORTS**: 补强共识
     - **REFINES**: 添加新维度 / 案例
     - **CONTRADICTS**: 显式冲突，更新 Synthesis 区
     - **NEW (sub-aspect)**: 同概念但新切面
   - 不存在 → 创建新 L3
4. 判断 skill：
   - 若 L2 的 `skill_target` 是已有 skill → 把新 references 加进去
   - 若 `extract_new_skill` → 启动 L4 新建流程
5. 若属于已有 L3.5 cross-book topic → 更新 topic 的 Source Authority Matrix 和 Concept Index

## 6. 质量门（Quality Gates）

任一 L2/L3/L3.5/L4 产物在 lint 阶段被检查：

| Layer | Gate | 错误处理 |
| --- | --- | --- |
| L2 | `citations_resolved == true` 但 Citations 区空 | 拒 |
| L2 | `concepts_to_promote` 含命名实体 | 拒 |
| L2 | 缺 Differential Value 段 | 警告 + 标记 `pending_diff_value: true` |
| L3 | Synthesis 区为空 | 拒（该页不应存在） |
| L3 | aliases 命中已有 concept 但未 merge | 拒 |
| L3.5 | Divergences 区为空但 sources ≥ 2 | 警告 |
| L4 | 指针卡缺 `codex_skill_path` 或路径不存在 | 拒 |

Lint 命令（占位，待 reading-pipeline skill 实装后填入）：
```bash
# placeholder - to be implemented in ${CODEX_SKILLS_PATH}/reading-pipeline/scripts/lint.py
```

## 7. 治理：季度再蒸馏（Quarterly Re-Distillation）

每季度跑一次：
1. 列出过去 90 天新增的 L2 / L3 / L3.5 产物
2. 对所有"sources ≥ 3"的 L3 概念页：重写 Synthesis 区，因新 sources 可能改变综合判断
3. 对所有 L3.5 topic：更新 Authority Matrix
4. 进 `_meta/knowledge-change-log.md` 留痕

触发：Hermes cron / 手动 `/loop`。

## 8. 与现有体系的兼容性映射

| 现有概念 | 本 schema 对应 |
| --- | --- |
| OpenClaw "L3 analysis" | **L2** Single-Book Distillation（原命名误导，本 schema 正名为 L2） |
| `_scratch/<project>/analysis/book{N}-l3.md` | **L2** 产物 |
| `_scratch/<project>/analysis/cross-book-synthesis-*.md` | **L3.5** 产物（应迁出 _scratch 到 `02_Wiki/书籍深度编译/`） |
| Codex skill SKILL.md + references | **L4** 真身 |
| `02_Wiki/方法与流程/` 现存 SOP | **L4** 指针卡或独立 method |
| `01_Raw/OpenClaw编译记录/` | **L2** raw 卡（自动同步） |
| `02_Wiki/书籍深度编译/00_本地下载书籍深度编译总索引.md` | **L3.5 顶层索引**（应升级为本 schema 的 topic-map 入口） |
| `02_Wiki/书籍深度编译/01_book2skill合并建议.md` | **L4 决策清单**（已与 §4 决策矩阵一致） |

## 9. 责任分工

| 角色 | 职责 |
| --- | --- |
| **Noah** | 拍板 RQ 命中、Synthesis 综合判断、skill 创建 / 合并决策 |
| **`reading-pipeline` skill** | 跑 L0 / L1 / L2 草稿、L3 草稿、唯一性 grep、lint |
| **现有 codex skill** (private-equity-investment-dd 等) | 消费 L3 / L4 产物，处理具体应用任务 |
| **Obsidian 同步层** | 把 L2 raw 卡自动落到 `01_Raw/OpenClaw编译记录/` |
| **Hermes** | 触发季度再蒸馏 cron |

## 10. 待办（本 schema 落地后续步骤）

- [ ] 改造 `02_Wiki/方法与流程/OpenClaw深度阅读编译流程.md` 引用本 schema（已消失的 reading-knowledge-compiler 工具链需要替换）
- [ ] 升级 `07_Templates/深度阅读分析模板.md` 为 L2 严格模板
- [ ] 新建 `07_Templates/wiki-concept-multi-source模板.md`（L3）
- [ ] 新建 `07_Templates/cross-book-synthesis模板.md`（L3.5）
- [ ] 新建 `07_Templates/skill-pointer模板.md`（L4 指针）
- [ ] 新建 `${CODEX_SKILLS_PATH}/reading-pipeline/` （L0-L4 全流程 skill）
- [ ] 修订 `${CODEX_SKILLS_PATH}/private-equity-investment-dd/SKILL.md` 引用本 schema
- [ ] 把 PE cross-book-synthesis 的 8-10 个核心概念回填为 L3 wiki-concept 页
- [ ] 更新 `_meta/agent-routing-index.md` 加入 reading-pipeline 路由
