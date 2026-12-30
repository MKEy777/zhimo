# 知墨

知墨是一个本地书稿处理和阅读工具。它将 PDF、EPUB 等书稿转换为带出处的 Markdown，提供原文检索、概念查阅、阅读笔记和复习。

## 功能

- **书稿处理**支持 HTML、EPUB、PDF、Markdown 和纯文本，也可通过外部工具转换 MOBI 和 AZW3。
- **阅读与查证**支持章节续读、并排对照和原文定位。可以按书查阅同名概念，或从词条跳到引文所在段落。
- **学习记录**支持划线、批注、自测、复习、笔记导出和本地备份。
- **检索与问答**支持本地关键词检索。配置 QMD 后可使用混合检索，配置兼容接口后可使用 AI 导师。发送问题前可以预览并选择附带的资料。

## 安装与使用

阅读器支持 Windows。安装依赖、构建前端并准备配套本地书库后，双击 [启动知墨.cmd](启动知墨.cmd)。书稿处理命令可以独立使用。

[安装与数据准备](docs/setup.md) · [阅读器使用说明](reader/README.md) · [书稿整理规范](docs/distill-conventions.md)

## 处理新书与更新索引

准备好依赖后，将有权使用的书稿放在 `books/`，并在项目根目录运行下列 PowerShell 命令。先用 `inspect` 查看书目标识，再将它填入后两条命令。

```powershell
.\.venv\Scripts\python.exe -m pipeline inspect
.\.venv\Scripts\python.exe -m pipeline extract --book "书目标识"
.\.venv\Scripts\python.exe -m pipeline prepare --book "书目标识"
```

带文本层的资料可在本机抽取。扫描件和文本层质量不足的页面会发送到云端 OCR 服务。所需配置见[安装说明](docs/setup.md#处理自己的书)。

抽取后的正文和分块保存在 `work/`，整理生成的资料保存在 `output/` 和 `wiki/`。已配置 QMD 时，可运行下列命令更新索引并检索本地资料。

```powershell
.\.venv\Scripts\python.exe -m pipeline qmd-index --embed
.\.venv\Scripts\python.exe -m pipeline search "检索词"
```

只更新关键词索引时可省略 `--embed`。搜索时加 `--lex` 只查关键词。

## 数据存放

书稿、抽取结果、学习记录、模型和密钥由使用者在本机管理。迁移阅读器时，可通过「设置 → 数据管理」备份和恢复学习记录。详见[笔记、备份和恢复](reader/README.md#笔记备份和恢复)。
