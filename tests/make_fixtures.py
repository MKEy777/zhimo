from __future__ import annotations

from pathlib import Path

import pymupdf
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent
FIXTURES = ROOT / "fixtures"
FONT_CANDIDATES = [
    Path(r"C:\Windows\Fonts\msyh.ttc"),
    Path(r"C:\Windows\Fonts\simhei.ttf"),
    Path(r"C:\Windows\Fonts\simsun.ttc"),
]


def font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in FONT_CANDIDATES:
        if path.exists():
            return ImageFont.truetype(str(path), size=size)
    return ImageFont.load_default()


def make_text_pdf(path: Path) -> None:
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 48), "测试书眉", fontsize=9, fontname="china-s")
    page.insert_text((72, 120), "第一章 价值", fontsize=18, fontname="china-s")
    page.insert_text(
        (72, 170),
        "商品的价值由生产它的社会必要劳动时间决定。",
        fontsize=12,
        fontname="china-s",
    )
    page.insert_text(
        (72, 210),
        "劳动生产率提高时，单位商品的价值量会下降。",
        fontsize=12,
        fontname="china-s",
    )
    page.insert_text((72, 760), "1", fontsize=9, fontname="china-s")
    page2 = doc.new_page()
    page2.insert_text((72, 48), "测试书眉", fontsize=9, fontname="china-s")
    page2.insert_text(
        (72, 120),
        "交换价值只是价值的表现形式。",
        fontsize=12,
        fontname="china-s",
    )
    page2.insert_text(
        (72, 160),
        "一种商品的价值通过另一种商品的使用价值表现出来。",
        fontsize=12,
        fontname="china-s",
    )
    page2.insert_text((72, 760), "2", fontsize=9, fontname="china-s")
    path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(path)
    doc.close()


def make_scanned_pdf(path: Path) -> None:
    pages = []
    texts = [
        ["扫描书眉", "第一章 使用价值", "物的有用性使物成为使用价值。", "1"],
        ["扫描书眉", "使用价值与交换价值不同。", "2"],
    ]
    for lines in texts:
        image = Image.new("RGB", (1240, 1754), "white")
        draw = ImageDraw.Draw(image)
        y = 80
        for index, line in enumerate(lines):
            size = 28 if index == 0 or line.isdigit() else 42
            draw.text((90, y), line, fill="black", font=font(size))
            y += 90 if index else 70
        pages.append(image)
    path.parent.mkdir(parents=True, exist_ok=True)
    pages[0].save(path, save_all=True, append_images=pages[1:])


def main() -> None:
    FIXTURES.mkdir(parents=True, exist_ok=True)
    make_text_pdf(FIXTURES / "text-book.pdf")
    make_scanned_pdf(FIXTURES / "scan-book.pdf")
    print(FIXTURES)


if __name__ == "__main__":
    main()
