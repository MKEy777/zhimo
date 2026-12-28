# 蒸馏写法

以 `01_马克思_政治经济学批判_序言与导言` 为样例。后文书按同一套字段写。

## 读什么

1. `work/<slug>/DISTILL.md`
2. `work/<slug>/relevance.json`
3. `work/<slug>/chunks/` 按编号读完
4. 需要核对时回到 `work/<slug>/book.md`

L1 的 `skip_chapters` 只作提示。若被标成跳过的章节含有全书总命题，仍要读。

不要用训练记忆补原文没有的细节。引文必须能在 `book.md` 里找到。

## pack.json

路径：`output/<slug>/pack.json`

必填：

- `book_id`、`title`、`overview`、`claims`、`status`
- 每条 claim：`id`、`topic`、`proposition`、`premises`、`argument`、`scope`、`counter`、`voice`、`anchors`
- 每个 anchor 至少有 `page`、`chapter` 或 `href` 之一，并且有不超过 100 字的 `quote`
- `quote` 必须能在 `work/<slug>/book.md` 里原样找到，包括原文的标点和用字
- HTML / EPUB 用 `chapter`，能写就补 `href` 和 `section`
- PDF 用 `page`，能写就补 `section`

`voice` 只取：

- `author`：作者自己的主张
- `reported`：作者转述他人
- `gloss`：蒸馏者概括，且必须能被锚点支撑

`topic` 用稳定短名，供跨书对比，例如 `生产支配的总体环节`。不要用“第一章”这种章节名。

`status`：

- `pending`：尚未蒸馏
- `draft`：已写但还有未锚定命题
- `ready`：每条命题都有锚点和短引文

`overview` 写问题、主张和论证路径，不写书评套话。

## explain.md

路径：`output/<slug>/explain.md`

固定六节：

1. 这本书要回答什么问题
2. 核心命题与前提
3. 论证如何推进
4. 关键概念
5. 作者自己承认的限制
6. 阅读时容易误读的地方

## L2 笔记

路径：`wiki/01_Raw/reading-notes/<date>-<slug>-L2.md`

按 reading-pipeline 模板写满第 0–12 节。完成后：

- `status: done`
- `domain` 用 `political_economy`、`institutional_economics` 或 `history_of_thought`
- `citations_resolved: true`
- `differential_value_filled: true`
- `concepts_to_promote` 与第 4 节 H3 完全一致
- 概念名用抽象框架名，不用人名、书名、工具名

第 2 节全书主张不超过 50 字。第 3 节写命题，不写章节标题。第 5 节每条框架都要有短引文。第 6 节若还没有已完成的对照书，写 `baseline`。

## 完成后

```powershell
.\.venv\Scripts\python.exe -m pipeline validate
```

L3 / L3.5 等 pack 为 `ready` 后再写。
