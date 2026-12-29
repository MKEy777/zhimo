# 参与开发

在 Windows 11 x64 使用 Node 24。执行 npm.cmd ci --ignore-scripts 和 npm.cmd run build。浏览器测试使用 Playwright 和已安装的 Chrome 或 Chromium。运行 node --import tsx --test --test-concurrency=3 tests/*.test.ts。

新增功能请补充隔离数据下的成功与失败用例。避免改动真实资料，勿提交书稿、数据库、密钥、临时文件和截图中的私人内容。引入依赖时更新锁文件、许可清单与发行检查。发行流程见 [P7 发行手册](docs/P7-发行手册.md)。
