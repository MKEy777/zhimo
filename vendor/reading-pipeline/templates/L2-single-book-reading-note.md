---
type: reading-note
reading_depth: L2
status: processing
stage: arrange
domain: general_learning
source_book: "<slug>"
source_path:
source_url:
author:
created: "{{date:YYYY-MM-DD}}"
updated: "{{date:YYYY-MM-DD}}"
openclaw_path:
rq_matches: []
differential_value_filled: false
citations_resolved: false
concepts_to_promote: []
skill_target:
next_action:
tags:
  - type/reading
  - reading_depth/L2
  - status/processing
  - stage/arrange
schema_ref: "_meta/reading-pipeline-schema.md#3-五层管道详细-spec"
---

# {{title}}

> **使用本模板前**：阅读 `_meta/reading-pipeline-schema.md` §3 L2 段。
> 本模板对应 L2 (Single-Book Distillation) 层。L2 = "把一本书的核心命题、可复用框架、独特价值、调用钩子抽出来"，不是"全书摘要"。
> 完成后请把 `domain` 从 `general_learning` 改成正式 domain（见 `_meta/knowledge-classification-schema.md` canonical domain）。

## 0. 基本信息

- **source**:
- **author**:
- **publish_date**:
- **type** (epub/pdf/article/...):
- **L0 抽取产物路径**: `_scratch/<project>/<slug>.txt`
- **L1 relevance.json 路径**: `_scratch/<project>/<slug>-relevance.json`
- **OpenClaw 编译记录卡**:
- **headings 总数**:
- **chars 总数**:

## 1. Reader Problem Brief

> 为什么读这本书。**这一段不可省**——它决定了后续 framework 抽取的取舍。

- **Reader / role**:
- **Reading goal**:
- **Core question**:
- **Desired output** (报告 / skill / 概念卡 / 对话):
- **Success criterion**:
- **RQ 命中**: <从 L1 relevance.json 拷贝命中的 research-question id>

## 2. Whole-Book Thesis

> 一句话作者主张。不超过 50 字。如果写不到一句话，说明还没读懂。

## 3. Argument Spine

> 编号列出作者的论证链。3-7 条为佳。每条是一个**命题**，不是一个章节标题。

1.
2.
3.

## 4. Reusable Frameworks

> **L3 概念抽取的源头**。每个 framework 用 H3 命名，命名必须精确（如 `Evidence Matrix`、`Order-Revenue-Collection Growth Test`）。
> 禁止把章节标题（"第二章"）当 framework 名。

### <Framework Name 1>

- **要素 / 维度**:
- **Operational form** (可操作步骤):
- **适用场景**:
- **(source: §章节 / line-anchor)** ← 必填，see §5 Citations

### <Framework Name 2>

- **要素 / 维度**:
- **Operational form**:
- **适用场景**:
- **(source: §章节 / line-anchor)**

## 5. Citations

> 每条 framework / 重要命题挂回原书 anchor。使用 `_scratch/<project>/<slug>-headings.md` 里的章节路径或行号。
> **质量门**: `citations_resolved: true` 但本段为空 → lint 拒。

| Framework / Claim | Source location | Verbatim quote (短句) |
| --- | --- | --- |
| Evidence Matrix | §第十一章 第3节 (line 4582) | "..." |
|  |  |  |

## 6. Differential Value

> **本书相对于 [已读书清单] 的独特价值**。必须是比较性的。
> 禁止写"本书很经典"、"内容丰富"这类抽象赞美。
> 若是该主题第一本读的书，写"该主题的开篇基准"，并列出本书在哪些 framework 上设了 baseline。

**已读对比书**:
-

**本书独特贡献**:
1. **<Framework / 章节>**: 相比 <已读书> 的 <X>，本书更 <Y>（更体系化 / 更可操作 / 更新颖案例 / 更严格论证 / ...）
2.

**本书相对劣势**:
1.

## 7. Boundaries / Critique

> 本书不适用场景、作者偏见、需交叉验证的部分。
> 没有边界的书 ≈ 没读懂；填"无明显边界"前先反复确认。

- **不适用**:
- **作者偏见**:
- **需交叉验证**:
- **数据 / 案例时效性**:

## 8. Useful Skill Contributions

> 本书可贡献到的 L4 skill。参考 `02_Wiki/书籍深度编译/01_book2skill合并建议.md` 的决策标准。
> 若**没有任何 framework 可贡献到 skill**，本书晋升路径仅到 L3。

- **现存 skill 可补强**:
  - `<codex-skill-slug>`: 把本书的 <Framework X> 加到 `references/<file>.md` 的 <module>
- **可能触发新 skill**:
  - 若 <某 framework> 在 ≥ 2 本书或 ≥ 2 场景被调用 → 候选新 skill `<slug>`

## 9. Distillation Recommendation

> **L2 → L3/L4 晋升的明确动作**。从下列选项中选一个或多个：

- [ ] `archive_only` — 仅留档，不晋升（请说明理由）
- [ ] `extract_new_concept: [concept1, concept2]` — 推到 L3，新建 wiki-concept
- [ ] `merge_into_concept: [existing-concept-slug]` — 推到 L3，追加到现存概念页
- [ ] `extract_new_skill: <slug>` — 推到 L4，新建 codex skill
- [ ] `merge_into_skill: <slug>` — 推到 L4，扩展现存 skill

**理由**:

## 10. 后续问题 (Open Questions)

> 读后形成的新问题。这些是未来可能升格为 `03_Areas/research-questions/` 的种子。

- [ ]
- [ ]

## 11. OpenClaw 编译状态

- [ ] L0 抽取已完成 (txt + headings + index.json)
- [ ] L1 RQ 匹配已完成 (relevance.json 生成)
- [ ] L2 蒸馏已完成 (本卡)
- [ ] Citations 已挂 anchor
- [ ] Differential Value 已对比已读书
- [ ] reading-index 已更新
- [ ] recall-index 已更新
- [ ] L3 概念页晋升已完成 (若 Distillation Recommendation 涉及)
- [ ] L4 skill 更新已完成 (若 Distillation Recommendation 涉及)

## 12. 反向链接锚点 (供 agent 检索)

> 本卡完成后，下列概念将进入 vault 检索路径。不要在此填入命名实体（人名 / 工具名 / Noah / SKILL 等）。

- 可调用框架: <Framework1>, <Framework2>
- 关联已有概念: [[<concept-page>]], [[<concept-page>]]
- 触发 skill: [[<skill-pointer-page>]]
- 主题地图: [[02_Wiki/书籍深度编译/<topic>-cross-book-synthesis]]
