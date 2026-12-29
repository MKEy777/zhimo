# 发行复核

基础包和 QMD 扩展各有根目录 `THIRD-PARTY-NOTICES.txt` 和 `SBOM.cdx.json`。基础包的许可正文位于 `程序/licenses/`，扩展的许可正文位于 `licenses/`。每份物料清单按 npm 锁文件核验版本，记录实际安装位置、前端打包来源及已发布的归档完整性值。同一组件在多处出现时保留各处位置。

## 许可记录

- 知墨采用 MIT。Open Deep Research 的改编范围、上游提交和授权随包。该上游提交的 MIT 版权署名是 LangChain。
- elkjs 0.12.2 采用其双许可中的 EPL-2.0 选项。随附 EPL 正文、对应的 elkjs 和 Eclipse Layout Kernel 0.12.2 源码坐标及构建入口。
- khroma 2.1.0 的 npm 元数据没有许可字段。原包的 `license` 载明 MIT 和两位作者的版权。
- Canvas 1.2.1 的 Windows 原生包包含独立 CycloneDX 清单。Skia 固定到 Canvas Git 标签指向的子模块提交；随附 Skia、各原生和 Rust 依赖的许可文本，并列出 MPL 组件对应的公开 crate 源码。
- OpenCC 生成的字典数据单列，使用 Apache-2.0 和原包通知。Node.js 24.22.0 保存完整运行时许可，包含 ICU/Unicode 文本分词与数据授权。
- KaTeX JavaScript 使用 MIT，随附字体使用 OFL 1.1。以文件摘要核实浏览器中的每个字体和锁定 npm 字体一致。PDF.js 的 Liberation Sans 1.07.4 随附 GPLv2 字体例外及对应源码归档。Foxit 字体、Adobe CMap、ICC 色彩配置和各 WASM 库均分项。
- QMD 附带 SQLite-vec 和 llama.cpp CPU 运行组件。SQLite-vec 原包的 `MIT OR Apache` 规范为 `MIT OR Apache-2.0`；两份文本均随附。固定的 llama.cpp 原生构建元数据注明 v0.9.0。
- 缺少许可文件的 Pi 及 Nano Canvas npm 子包使用对应源码发行的根许可。AWS SDK 的三个包使用同一项目 Apache-2.0 许可文本；abstract-logging 使用作者在该版本 README 引用的 MIT 正文；data-uri-to-buffer 采用固定提交的 README 许可段；proxy-agent-negotiate 用同一上游工作区的作者 MIT；saxes 使用其固定提交的 LICENSE。

## 解压后扫描

`npm.cmd run release:audit` 在独立源码和两个已解压候选包上执行同一个 `auditTree`。Gitleaks 固定为 Windows x64 8.30.1，第一次从官方 GitHub Releases 取得归档并校验 SHA-256。缓存默认位于 `.runtime/p7/cache`，可用 `ZHIMO_RELEASE_CACHE` 指向单独缓存。保留已校验的 Gitleaks ZIP 和 Liberation 源码归档即可断网复验。扫描仅读解压目录，扫描器报告保留在进程内，临时解出的扫描器会清除。

审计依次检查路径和文件类型、物料文件摘要、内容规则及 Gitleaks。诊断仅含规则、相对路径的 SHA-256 前二十位和行号。复验时将解压包内的相对路径统一转成正斜杠后，以 UTF-8 计算摘要，对照本地命中的文件和行。源码测试中的合成数据和上游公开示例采用规则、路径、行号及完整文件摘要的组合复核。打包后的 Pi 模型目录条目须同时匹配 Gitleaks 命中位置的完整条目、已复核文件名及摘要、随包 JSON 文件的实际摘要。更改文件或命中内容会触发重新审核。
