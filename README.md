# 知墨 · 书籍蒸馏与跨书阅读

知墨把书稿处理、原文检索和阅读笔记放在同一个本地项目里。`pipeline/` 负责正文抽取与知识库整理，`reader/` 提供 Windows 阅读器、独立概念词库和本地学习记录。

**首次克隆请先看[安装与数据准备](docs/setup.md)。** 普通 Git 克隆已包含两个第三方工具的必要文件。仓库保留源码、阅读计划、整理过的词条与引文、测试和验收记录。完整书库、个人学习记录、模型、密钥和前端构建产物在本机单独管理。

[![在读本中查阅社会必要劳动时间](reader/资本论查词.png)](reader/资本论验收.md)

## 用知墨连续阅读

已经配好书库和运行环境时，在 Windows 文件夹里双击 [启动知墨.cmd](启动知墨.cmd)。首次打开从《如何读这份精华》开始，之后自动回到上次阅读的位置。书库、笔记、复习和精确搜索均可离线使用。

[知墨使用说明](reader/README.md) · [《资本论》阶段验收](reader/资本论验收.md) · [1.0 验收记录](reader/验收报告.md) · [十书阅读顺序](阅读顺序.md)

## 直接阅读与检索

本节和下方产物表里的 `wiki/`、`work/` 和 `output/` 链接会在恢复本机资料后生效。

从 [Wiki 首页](wiki/index.md) 按问题选章、查概念、打开十本主读的原文。连续阅读可打开[《十书综合精华》](output/cross-book/十书综合精华.md)。要核对一个说法，按[交叉验证操作卡](wiki/02_Wiki/methods/political-economy-crosscheck.md)区分同名概念，再回到各书的卷章或页码。

在项目根目录打开 PowerShell。默认检索使用 `qmd query`，结合关键词、向量检索、查询扩写和重排。知道原书用词时可加 `--lex`，只走关键词检索。

```powershell
.\.venv\Scripts\python.exe -m pipeline search "工资为什么跟不上生产率"
.\.venv\Scripts\python.exe -m pipeline search --lex "社会必要劳动时间"
```

命中路径中的 `reader` 对应合本与分章，`wiki` 对应概念、笔记和综合页，`books` 对应 `work/<slug>/book.md`。默认显示 8 条，优先各列一条读本、概念页和原文命中。用 `-n` 调整条数。路径末尾的数字指向 Markdown 行号，引用前请核对上下文、作者和卷章。

## 处理流程

1. **L0 抽取**：检测来源 → 抽出带锚点的 Markdown / 纯文本 / 标题
2. **L1 匹配**：按研究问题决定深读、定向读、略读或跳过
3. **L2 读书笔记**：单书命题、框架、出处
4. **L3 概念页**：跨书概念聚合
5. **L3.5 跨书综合**：共识、分歧、权威矩阵
6. **L4 交叉验证**：按同词对照查阅读本、概念页与原文，判断支持、修正、矛盾或扩展

原始书稿放在本机。扫描页识别会上传到 DTMaaS。`books/`、`work/`、`output/`、`wiki/` 默认不入库。

## 来源怎么选

同一本书按这个顺序取正文：清洗后的 HTML → EPUB → 文本层 PDF → 扫描 PDF。MOBI / AZW3 只在没有更好来源时使用。

| 来源 | 抽取工具 |
| --- | --- |
| HTML | 本地 HTML 抽取，必要时 Pandoc |
| EPUB | 本地 EPUB 抽取，失败后走 book-to-skill，再失败走 Pandoc |
| MOBI / AZW3 | Pandoc，必要时 Calibre `ebook-convert` |
| 文本层 PDF | Docling（本地 `models/docling`），失败回退 PyMuPDF |
| 扫描 PDF / 薄弱页 | DTMaaS `qwen3.8-flash` |

扫描件 OCR 使用 DTMaaS `qwen3.8-flash`。先复制 `.env.example` 为 `.env` 并填入 `MAAS_API_KEY`。结果缓存在 `work/<slug>/pages_maas/`。

## 环境

- Windows
- 本仓库虚拟环境：Python 3.12（`.venv`）
- Docling、Pandoc、qmd 按需配置。两个随仓库提供的工具见[第三方来源](vendor/README.md)
- Python 包默认从清华 PyPI 镜像拉取，阿里云作为备用索引
- PowerShell 请用 `qmd.cmd`，不要用 `qmd.ps1`

```powershell
.\.venv\Scripts\python.exe -m pipeline doctor
```

## 处理新书与更新索引

1. 把书放进 `books/`。可以是单文件，也可以是一本书一个文件夹。支持 `.pdf` `.epub` `.html` `.txt` `.md` `.mobi` `.azw3`。
2. 初始化知识库并检查环境：

```powershell
.\.venv\Scripts\python.exe -m pipeline wiki-init
.\.venv\Scripts\python.exe -m pipeline inspect
```

3. 抽取与准备：

```powershell
.\.venv\Scripts\python.exe -m pipeline extract --book 书名或slug
.\.venv\Scripts\python.exe -m pipeline prepare --book 书名或slug
```

扫描件、混合文本层、乱码隐藏文本层会走 `qwen3.8-flash` OCR。扫描页会上传到 DTMaaS。强制整本 OCR：

```powershell
.\.venv\Scripts\python.exe -m pipeline extract --book 书名或slug --force-ocr
```

4. 按 `docs/distill-conventions.md`、`.cursor/skills/book-explain/SKILL.md` 与 `.cursor/skills/reading-pipeline/SKILL.md` 填写 pack、L2、L3。样例是马克思《政治经济学批判》序言与导言。
5. 校验、生成跨书对比草稿并刷新索引。修改读本或 Wiki 后，单独运行 `qmd-index --embed` 即可更新全文索引并补齐向量。`qmd-index` 单独运行只更新全文索引。

```powershell
.\.venv\Scripts\python.exe -m pipeline validate
.\.venv\Scripts\python.exe -m pipeline cross
.\.venv\Scripts\python.exe -m pipeline qmd-index --embed
qmd.cmd status
```

对于已经抽取的书，`chain` 会依次初始化知识库、准备分块与笔记、更新索引并生成向量。

```powershell
.\.venv\Scripts\python.exe -m pipeline chain
```

## 产物

| 路径 | 内容 |
| --- | --- |
| `work/<slug>/inspect.json` | 文本层检测 |
| `work/<slug>/book.md` | 带 `<!-- page: N -->` 或 chapter 锚点的正文 |
| `work/<slug>/chunks/` | 供逐段蒸馏的分块 |
| `work/scratch/political-economy/` | L0 纯文本、标题、L1 relevance.json |
| `output/<slug>/pack.json` | 带出处锚点的命题包 |
| `output/<slug>/explain.md` | 单书讲解提纲 |
| [wiki/index.md](wiki/index.md) | 读本、四组问题、概念目录与原文入口 |
| `wiki/01_Raw/reading-notes/` | L2 读书笔记 |
| `wiki/02_Wiki/concepts/` | L3 概念页 |
| `wiki/02_Wiki/cross-book/` | L3.5 跨书综合 |
| [交叉验证操作卡](wiki/02_Wiki/methods/political-economy-crosscheck.md) | L4 使用入口与[执行说明](.cursor/skills/political-economy-crosscheck/SKILL.md) |
| `output/cross-book/COMPARE.md` | 按议题归并的对比草稿 |
| `output/cross-book/analysis.md` | 跨书对照判断 |
| [十书综合精华.md](output/cross-book/十书综合精华.md) | 按问题组织的综合精华读本 |
| [读本分章](output/cross-book/reader/00-如何读这份精华.md) | 导读与十三章，检索排除 `reader/_meta/` 写作资料 |

跨书结论必须回到页码核对，不能只看自动归并表。
