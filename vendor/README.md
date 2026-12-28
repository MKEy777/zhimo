# 随项目提供的第三方工具

以下文件随普通 Git 克隆一起取得。更新工具时请核对上游版本，保留相应的版权声明和许可证。

| 工具与来源 | 上游版本 | 本项目使用的部分 |
| --- | --- | --- |
| [book-to-skill](https://github.com/virgiliojr94/book-to-skill/tree/ef3421a7a25f858c45e86119afc33eaba158de8e) · [MIT](book-to-skill/LICENSE.md) | `ef3421a7a25f858c45e86119afc33eaba158de8e` | Python 包、抽取脚本、技能说明和参考资料。三个 Python 文件清除了多余的行尾或文件末空白。 |
| [reading-pipeline](https://github.com/noahnan-max/reading-pipeline/tree/a15a748c962cd34e4b90219be9b9727a52b97090) · [MIT](reading-pipeline/LICENSE) | `a15a748c962cd34e4b90219be9b9727a52b97090` | 技能说明、模板、知识库结构、参考资料和示例配置。 |

在项目根目录执行 `python -m pipeline wiki-init`，会按当前项目位置生成 `reading-pipeline/config.yaml` 和本机技能目录链接。该配置包含本机路径，Git 会忽略它和生成的链接。
