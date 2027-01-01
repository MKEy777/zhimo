# 安装与数据准备

以下命令在 Windows PowerShell 中从仓库根目录运行。

## Studio 主产品

安装 Node.js 24，然后构建 Studio。首次启动即可在书架打开内置公版试读卷。用自己的书编读本时，在书架配置主模型并拖入原著。

```powershell
npm.cmd --prefix studio ci --ignore-scripts
npm.cmd --prefix studio run build
npm.cmd --prefix studio run build:source-launcher
```

双击 `studio/build/launcher/知墨.exe` 打开书架，默认地址为 `http://127.0.0.1:18769/`。后台委托完成或暂停后，用 [关闭知墨.cmd](../关闭知墨.cmd) 退出。资料默认位于 `studio/.local/`。[Studio 使用与备份](../studio/README.md)

## Reader 旧书库

已有配套旧书库时，按下面的步骤单独安装 Reader。需要 Python 3.12、uv 和 Node.js 24。

### 1. 安装并构建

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

### 2. 按用途准备数据

阅读器当前依赖与内置目录及词库匹配的本地书库。从自己的备份恢复 `work/`、`output/` 和 `wiki/`，保留书库原有目录结构。阅读器会加载抽取后的原文、命题包、读本、单书笔记和概念页。原始 PDF 或 EPUB 用于重新抽取。

普通克隆只提供源码与配置模板。没有配套书库时，可构建前端、运行独立测试，或通过书稿处理命令整理自己的资料。

恢复资料后运行以下命令核对词库，再双击[启动旧书库.cmd](../启动旧书库.cmd)。

```powershell
.\.venv\Scripts\python.exe -B -m reader.lexicon_check --json
```

个人进度和笔记保存在 `%LOCALAPPDATA%\Zhimo`。迁移时按[备份与恢复说明](../reader/README.md#笔记备份和恢复)单独导入。模型密钥在新电脑上单独设置。

## 独立书稿处理工具

命令行工具 `pipeline` 使用项目根目录的 Python 虚拟环境和[第三方工具](../vendor/README.md)。首次运行时，请先创建 `.venv` 并安装根目录的 `requirements.txt`。Studio 用户可直接在书架导入原著。

### 处理自己的书

把有权使用的资料放入 `books/`，运行以下命令初始化模板和本机路径。已有自定义配置时，先备份 `vendor/reading-pipeline/config.yaml`，初始化会重写它。

```powershell
.\.venv\Scripts\python.exe -m pipeline wiki-init
.\.venv\Scripts\python.exe -m pipeline inspect
```

扫描页 OCR 会把待识别的页面发给 DTMaaS。需要此功能时，将 [.env.example](../.env.example) 复制为本机的 `.env` 并配置密钥。Pandoc、Calibre、本地 Docling 模型和 QMD 索引按用途另行准备。可运行 `python -m pipeline doctor` 检查工具状态。

### 处理新书与更新索引

将 `inspect` 列出的书目标识填入下面的命令。

```powershell
.\.venv\Scripts\python.exe -m pipeline extract --book "书目标识"
.\.venv\Scripts\python.exe -m pipeline prepare --book "书目标识"
```

抽取后的正文和分块保存在 `work/`，整理生成的资料保存在 `output/` 和 `wiki/`。已配置 QMD 时，可运行下列命令更新索引并检索本地资料。

```powershell
.\.venv\Scripts\python.exe -m pipeline qmd-index --embed
.\.venv\Scripts\python.exe -m pipeline search "检索词"
```

只更新关键词索引时可省略 `--embed`。搜索时加 `--lex` 只查关键词。

## 验证 Reader 与书稿处理工具

不依赖个人书库的测试使用临时数据和模拟接口。QMD 集成测试在未安装对应命令时会跳过。Node 命令默认只跑术语匹配测试。

```powershell
.\.venv\Scripts\python.exe -B -m pytest -q tests reader/tests/test_store.py reader/tests/test_tutor.py
node.exe --experimental-strip-types --test tests/term-reader.spec.mjs
```

准备本地书库、构建前端并安装 Chrome 后，可按[维护与复验](../reader/README.md#维护与复验)运行完整集成测试。

## 提交范围

提交代码、依赖清单、通用说明和测试。书库目录使用空目录占位文件。词库和截图中的引文也需核对可分享范围。

个人密钥、数据库、导出笔记、模型和书稿应保存在受忽略规则保护的目录内。提交前用 `git diff --cached --stat` 和 `git diff --cached --check` 检查暂存内容。
