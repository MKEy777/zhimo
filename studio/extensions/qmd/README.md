# 知墨 QMD CPU 扩展

将发行包内的 `qmd` 目录解压到知墨的 `扩展` 目录。扩展随对应版本的 Windows x64 知墨运行。程序启动后可在诊断中查看检索状态。移除扩展时，删除或移走 `扩展/qmd` 即可继续使用基础检索。

安装后可使用 QMD 的词法检索。需要向量检索时，可将已有的 `embeddinggemma-300M-Q8_0.gguf` 放入 `扩展/qmd-models`，也可用环境变量 `QMD_EMBED_MODEL` 传入已有 GGUF 文件的绝对路径。知墨还会识别 QMD 缓存中已有的 `hf_ggml-org_embeddinggemma-300M-Q8_0.gguf`。缺少模型或模型无法加载时继续使用词法检索。以上路径中的模型由用户自行提供，扩展在本地执行。
