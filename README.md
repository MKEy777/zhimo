# 知墨

**知墨 Studio 是本项目的主产品。** 把几本原著拖进书架，告诉知墨想弄懂的问题，就能委托它编一本带出处的综合读本。成书后可以离线精读、查概念、核对原句和记笔记。

## 打开知墨

**Windows 源码版**使用 Node.js 24。首次使用时，在仓库根目录打开 PowerShell，执行以下命令。

```powershell
npm.cmd --prefix studio ci --ignore-scripts
npm.cmd --prefix studio run build
npm.cmd --prefix studio run build:source-launcher
```

双击 `studio/build/launcher/知墨.exe` 打开书架。也可以为它创建桌面快捷方式。关掉浏览器后，已确认的研究会在本机继续。需要退出时，先暂停进行中的委托，再双击 [关闭知墨.cmd](关闭知墨.cmd)。

**Windows 便携版**解压后双击 `知墨.exe`，通过系统托盘退出。当前版本为本地发行候选版。[发行与验收记录](studio/docs/P7-验收.md)

## 从试读到编书

1. 打开书架上的《自学时，为什么还要请教别人？》，点「善假于物」查词，再点出处核对荀子的原话。按 Esc 返回。试读和日常阅读都可离线进行。
2. 配置自己的模型接口，将 PDF、EPUB、HTML、Markdown 或 TXT 拖进书架。检查书稿，选轻量研究或深度精读，拟定并确认计划。轻量研究交付 3–5 节报告和主干图，深度精读交付分章读本、词卡与关系图。
3. 选中正文发送到精读 Agent，查看解释或对比表，保存为笔记。改写先看前后对比，采纳后可撤销。

确认深度精读后，所选模型服务会分批收到纳入通读的全部正文。源码版资料默认保存在 `studio/.local/`，便携版保存在程序旁的「资料」目录。迁移时从书架的「数据与备份」导出 `.zmbak`。

[Studio 使用说明](studio/README.md) · [隐私说明](studio/PRIVACY.md) · [参与开发](studio/CONTRIBUTING.md) · [Studio 许可证](studio/LICENSE)

## 使用已有书库

**知墨 Reader** 是兼容旧书库的独立阅读器。已有政治经济学十书等配套资料的用户，双击 [启动旧书库.cmd](启动旧书库.cmd) 继续阅读，沿用原来的划线、笔记、自测和复习记录。

Reader 的学习记录默认在 `%LOCALAPPDATA%\Zhimo`，通过「设置 → 数据管理」备份和恢复 `.sqlite3`。两个模块各自管理资料和备份。

[Reader 使用说明](reader/README.md) · [旧书库安装与数据准备](docs/setup.md#reader-旧书库) · [独立书稿处理与索引](docs/setup.md#处理新书与更新索引) · [书稿整理规范](docs/distill-conventions.md)
