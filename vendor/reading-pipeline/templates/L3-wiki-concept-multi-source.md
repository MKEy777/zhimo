---
type: wiki-concept
concept: "<精确命名,不用中文短语,如 Evidence Matrix>"
aliases: ["<中文同义>", "<英文同义>"]
status: active
stage: arrange
domain: [<canonical-domain-1>]
sources:
  - book: "<book-slug>"
    section: "§章节路径"
    take: "<这本书在这个概念上贡献的核心点>"
related_concepts: []
used_by_skills: []
contradictions: []
last_redistilled: "{{date:YYYY-MM-DD}}"
created: "{{date:YYYY-MM-DD}}"
updated: "{{date:YYYY-MM-DD}}"
schema_ref: "_meta/reading-pipeline-schema.md#3-五层管道详细-spec"
tags:
  - type/wiki-concept
  - reading_depth/L3
retrieval_priority: P1
---

# {{title}}

> **使用本模板前**: 读 `_meta/reading-pipeline-schema.md` §3 L3 段。
> L3 = 跨书概念聚合。如果只有 1 个 source 且没有未来 source 计划,先考虑是否真的需要新建 — L2 reading-note 可能就够了。
> **创建前必做**: grep `02_Wiki/概念与模型/` 的 `concept:` 和 `aliases:` 字段,确保不创建分叉。

## 0. 一句话定义

> 30 字以内。如果定义不出来,本页不该存在。

## 1. Convergence (共识)

> 多 source 一致的部分。即使只有 1 个 source,也写"目前唯一来源主张..."。
> 共识应该是**抽象命题**,不是引用句。

-

## 2. Divergence / Trade-offs (分歧)

> 多 source 显式冲突或互补。**禁止抹平**。
> 即使只有 1 个 source,也必须存在本段(写"待第二个 source 加入后填充"+ 列出已知的 trade-off 维度)。

| 维度 | Source A 主张 | Source B 主张 | 张力 |
| --- | --- | --- | --- |
|  |  |  |  |

**单源时的占位**:
- 已知 trade-off 维度: <如"严格性 vs 操作性"、"宽度 vs 深度">
- 待补 source: <列出可能的下一本书>

## 3. My Synthesis (我的综合判断)

> **本页存在的核心理由**。Noah 在多 source 张力之上的判断。
> 空 = 本页不应存在(lint 拒)。
> Synthesis 应当回答: "面对上面的分歧,我的立场是什么?为什么?"

### 3.1 立场

### 3.2 适用边界

### 3.3 与我的 5 大 RQ 的关系

- RQ?:

## 4. Operational Form (可执行形式 / SOP)

> 把 Synthesis 变成可执行步骤。这是 agent 在未来非原书语境下能直接用的部分。

### 4.1 触发条件

### 4.2 操作步骤

1.
2.
3.

### 4.3 验收标准

### 4.4 反模式 (Anti-patterns)

- ❌

## 5. Triggers (调用场景 / 语义钩子)

> Agent 在**非该书原语境**下检索时的命中钩子。关键词 + 场景描述。

**关键词**:
- ``
- ``

**典型场景**:
- 当用户说 / 任务涉及: ...

**反例**(看似相关实则不应触发):
-

## 6. Source Detail (Sources 字段的展开)

> 每个 source 在本概念上的具体贡献。frontmatter 的 `sources[].take` 是一句话,这里展开。

### 6.1 <book-slug-1> § <章节>

- **Take**:
- **Verbatim** (≤ 100 字):
- **本 source 的独特视角**:
- **本 source 的局限**:

### 6.2 <book-slug-2> § <章节>

- **Take**:
- **Verbatim**:
- **本 source 的独特视角**:
- **本 source 的局限**:

## 7. Related Concepts (双向链接)

> 同一 wiki 体系内相关概念。**双向链接** — 加链接时记得到对方页面也加回链。

- **上游概念**(本概念依赖它们): [[<concept>]]
- **下游概念**(本概念的应用): [[<concept>]]
- **平行概念**(同一抽象层): [[<concept>]]
- **冲突概念**(代表相反主张): [[<concept>]]

## 8. Skills That Use This Concept

> 哪些 L4 codex skill 引用本概念。

- [[02_Wiki/方法与流程/<skill-pointer>]] — 在该 skill 的 `<reference-file>` 中被引用

## 9. Distillation History

> 每次有新 source 加入或 Synthesis 更新时,在此追加一条。

| 日期 | 操作 | 触发 source | Synthesis 是否改变 |
| --- | --- | --- | --- |
| {{date:YYYY-MM-DD}} | created | <book-slug> | initial |
