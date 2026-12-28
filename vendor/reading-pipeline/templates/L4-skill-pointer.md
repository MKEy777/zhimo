---
type: method
skill_kind: codex-skill-pointer
reading_depth: L4
status: active
stage: present
domain: [<canonical-domain-1>]
codex_skill_path: "~/.codex/skills/<slug>/SKILL.md"
codex_skill_slug: "<slug>"
source_concepts: []
source_books_topic: "<topic-slug, 链到 02_Wiki/书籍深度编译/<topic>>"
source_l3_5_synthesis: "[[02_Wiki/书籍深度编译/<topic>-cross-book-synthesis]]"
triggers: []
created: "{{date:YYYY-MM-DD}}"
updated: "{{date:YYYY-MM-DD}}"
last_skill_sync: "{{date:YYYY-MM-DD}}"
schema_ref: "_meta/reading-pipeline-schema.md#3-五层管道详细-spec"
tags:
  - type/method
  - skill_kind/codex-skill-pointer
  - reading_depth/L4
retrieval_priority: P0
---

# {{title}} — Codex Skill 指针卡

> **本卡的角色**: 让 Obsidian 端 agent 在检索"方法 / SOP / 可调用流程"时看到本 skill。**真身在 `codex_skill_path`,不在本卡**。
> 本卡**不复制 SKILL.md 内容**,只给入口 + 触发器 + 概念溯源。复制内容会随时间漂移,造成两边不一致。

## 1. 一句话能力

> 这个 skill 能完成什么任务。30 字以内。

## 2. 何时调用 (Triggers)

> 关键词 + 场景。Agent 根据本节判断是否激活该 skill。

**关键词**:
- ``
- ``

**典型任务**:
-
-

**反例**(看似相关但不应调用):
-

## 3. 输入与输出契约

### 3.1 期望输入

-
-

### 3.2 默认输出形态

-
-

### 3.3 不输出 / 不承担

-

## 4. Source Concepts (本 skill 依赖的 L3 概念页)

> 列出本 skill 引用的所有 wiki-concept。**双向链接** — 这些 concept 页的 `used_by_skills:` 字段应反向列出本 skill。

- [[02_Wiki/概念与模型/<concept-1>]] — 用于 <skill 的哪个 module>
- [[02_Wiki/概念与模型/<concept-2>]] — 用于 <skill 的哪个 module>

## 5. Source Topic (本 skill 蒸馏自哪个跨书 cluster)

- 跨书综合: [[02_Wiki/书籍深度编译/<topic>-cross-book-synthesis]]
- 主要 source books:
  - [[01_Raw/OpenClaw编译记录/<date>-<slug-1>]]
  - [[01_Raw/OpenClaw编译记录/<date>-<slug-2>]]

## 6. SKILL.md 与 references/ 结构 (mirror 自 codex 端,只列结构不抄内容)

> 当 codex skill 端结构变更时,**只更新本节,不要复制内容**。

```
~/.codex/skills/<slug>/
├── SKILL.md              # 主入口 + Operating Contract
└── references/
    ├── workflow.md       # <一句话作用>
    ├── ...
```

## 7. 与现存 skill 的边界

> 本 skill **不做** 什么,谁来做。避免与其他 skill 重叠或撞车。

| 邻近 skill | 边界 | 何时切换到对方 |
| --- | --- | --- |
| [[02_Wiki/方法与流程/<other-skill>]] |  |  |

## 8. 升级历史 (与 cross-book synthesis 同步)

> 跨书 synthesis 触发的 skill 升级在此追加。

| 日期 | 触发 | 升级类型 | 影响 reference |
| --- | --- | --- | --- |
| {{date:YYYY-MM-DD}} | initial extraction | created | all |

## 9. 验收与 self-test

> 链到 codex skill 端的 self-test 文件,**不复制**。

- Self-test: `~/.codex/skills/<slug>/references/self-test.md`
- 上次验收日期:
- 上次验收发现的问题:

## 10. 调用范例 (可选)

> 1-2 个真实调用记录的链接(`05_Outputs/` 或 `04_Projects/` 里的实际产出)。

-
