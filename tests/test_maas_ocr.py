from pipeline.maas_ocr import layout_from_maas_text


def test_layout_from_flash_text_keeps_page_and_paragraphs() -> None:
    text = """8

是社会中的非正规制约嵌入的结果。尽管正规制约可能由于
政治或司法决定的影响而在一夜间发生变化。

更令人困惑的是，如何解释社会中经济福利的长期停滞。
"""
    layout = layout_from_maas_text(text, page=20)
    assert layout.page == 20
    assert layout.header == "8"
    assert layout.body[0].startswith("是社会中的非正规制约嵌入的结果")
    assert "司法决定" in layout.body[0]
    assert layout.body[1].startswith("更令人困惑的是")
    assert layout.footnotes == []


def test_layout_from_flash_text_keeps_footnotes() -> None:
    text = """正文一段。

> 脚注: 参见诺思 1990 年的讨论。
"""
    layout = layout_from_maas_text(text, page=3)
    assert layout.body == ["正文一段。"]
    assert layout.footnotes == ["参见诺思 1990 年的讨论。"]
