# 首次克隆与数据准备

适用环境为 Windows PowerShell、Git、Python 3.12、uv 和 Node.js 24。以下命令从仓库根目录运行。两项[第三方工具](../vendor/README.md)以普通文件随源码提供。

## 1. 安装并构建

新克隆的目录先创建虚拟环境。已有 `.venv` 的工作区跳过第一行。

```powershell
uv venv --python 3.12 .venv
uv pip install --python .\.venv\Scripts\python.exe -r reader\requirements.txt
npm.cmd --prefix reader/frontend ci
npm.cmd --prefix reader/frontend run build
```

只使用配好书库的阅读器时，以上依赖已经足够。前端文件生成在 `reader/frontend/dist/`，由 Python 服务提供。处理新书或运行下面的 Python 测试，还需安装抽取工具和测试依赖。

```powershell
uv pip install --python .\.venv\Scripts\python.exe -r requirements.txt pytest
```

## 2. 按用途准备数据

### 恢复十书阅读器

从自己的工作区备份恢复 **同一套** `work/`、`output/`、`wiki/`。保留[阅读顺序](../阅读顺序.md)里对应的目录名和文件名。阅读器会读取各书的 `book.md`、命题包 `pack.json`、读本 00 至 13 章、跨书分析、单书笔记、概念页和核对资料。原始 PDF 或 EPUB 用于重新抽取，日常查阅使用已经整理好的文件。

普通克隆不含这些资料。只有书名或单独运行 `wiki-init` 无法还原人工编写的课程。没有这套书库时，仍能构建前端、运行下方独立测试、使用处理流程整理自己的书。

恢复资料后运行以下命令核对词库，再双击[启动知墨.cmd](../启动知墨.cmd)。

```powershell
.\.venv\Scripts\python.exe -B -m reader.lexicon_check --json
```

个人进度和笔记保存在 `%LOCALAPPDATA%\Zhimo`。迁移时按[备份与恢复说明](../reader/README.md#笔记备份和恢复)单独导入。模型密钥在新电脑上单独设置。

### 处理自己的书

把有权使用的资料放入 `books/`，运行以下命令初始化模板和本机路径，再按[处理新书与更新索引](../README.md#处理新书与更新索引)继续。已有自定义配置时，先备份 `vendor/reading-pipeline/config.yaml`，初始化会重写它。

```powershell
.\.venv\Scripts\python.exe -m pipeline wiki-init
.\.venv\Scripts\python.exe -m pipeline inspect
```

扫描页 OCR 会把待识别的页面发给 DTMaaS。需要此功能时，将 [.env.example](../.env.example) 复制为本机的 `.env` 并配置密钥。Pandoc、Calibre、本地 Docling 模型和 QMD 索引按用途另行准备。可运行 `python -m pipeline doctor` 检查工具状态。

## 3. 验证源码

不依赖个人书库的测试使用临时数据和模拟接口。QMD 集成测试在未安装对应命令时会跳过。Node 命令默认只跑术语匹配测试。

```powershell
.\.venv\Scripts\python.exe -B -m pytest -q tests reader/tests/test_store.py reader/tests/test_tutor.py
node.exe --experimental-strip-types --test tests/term-reader.spec.mjs
```

恢复十书资料、构建前端并安装 Chrome 后，可按[维护与复验](../reader/README.md#维护与复验)运行完整集成测试。验收报告中指向 `reader/.runtime/` 的原始日志只保留在验收电脑上。

## 提交范围

Git 记录代码、依赖清单、前端锁文件、词库、说明、测试和验收摘要。书库目录只记录空目录占位文件。词库包含原文摘录，界面截图也会展示部分读本内容。公开分享前请核对这些材料的使用范围和仓库可见性。

个人密钥、数据库、导出笔记、模型和书稿应保存在受忽略规则保护的目录内。提交前用 `git diff --cached --stat` 和 `git diff --cached --check` 检查暂存内容。
