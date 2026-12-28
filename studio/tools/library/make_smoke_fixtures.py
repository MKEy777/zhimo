"""Generate small synthetic files for the Windows document smoke test."""
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from PIL import Image, ImageDraw
from reportlab.lib.colors import HexColor
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas


OUTPUT = Path(__file__).resolve().parents[2] / ".runtime" / "library" / "fixtures"


def write_pdf():
    pdf = Canvas(str(OUTPUT / "fixture.pdf"), pagesize=(360, 220), invariant=True)
    pdf.setTitle("Zhimo P0 PDF fixture")
    pdf.setFillColor(HexColor("#213751"))
    pdf.setFont("Helvetica-Bold", 20)
    pdf.drawString(30, 176, "Windows PDF smoke")
    pdf.setFont("Helvetica", 12)
    pdf.drawString(30, 147, "A precise quotation on the text layer.")
    pdf.setFillColor(HexColor("#2461A6"))
    pdf.rect(30, 45, 100, 65, fill=1, stroke=0)
    pdf.showPage()
    image = Image.new("RGB", (300, 160), "white")
    canvas = ImageDraw.Draw(image)
    canvas.rectangle((10, 10, 290, 150), fill="#F0CC64")
    canvas.text((24, 35), "Raster-only page", fill="#213751")
    pdf.drawImage(ImageReader(image), 30, 30, width=300, height=160)
    pdf.save()


def write_epub():
    container = """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>"""
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="fixture">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="fixture">urn:zhimo:windows-p0</dc:identifier>
    <dc:title>Zhimo P0 EPUB fixture</dc:title><dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="one" href="one.xhtml" media-type="application/xhtml+xml"/>
    <item id="two" href="two.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="one"/><itemref idref="two"/></spine>
</package>"""
    xhtml = ('<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" '
             'xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN">'
             '<head><title>{title}</title></head><body>{body}</body></html>')
    with ZipFile(OUTPUT / "fixture.epub", "w", compression=ZIP_DEFLATED) as epub:
        epub.writestr("mimetype", "application/epub+zip", compress_type=ZIP_STORED)
        epub.writestr("META-INF/container.xml", container)
        epub.writestr("OPS/book.opf", opf)
        epub.writestr("OPS/nav.xhtml", xhtml.format(title="Contents", body=
            '<nav epub:type="toc"><ol><li><a href="one.xhtml">第一章</a></li>'
            '<li><a href="two.xhtml">第二章</a></li></ol></nav>'))
        epub.writestr("OPS/one.xhtml", xhtml.format(title="第一章", body=
            '<h1>第一章</h1><p id="decoy">精准定位引文只在下一章才带锚点。</p>'))
        epub.writestr("OPS/two.xhtml", xhtml.format(title="第二章", body=
            '<h1>第二章</h1><p>上一段交代上下文。</p>'
            '<p id="target">𠮷起点：精准<em>定位</em>引文，后文继续。</p><p>下一段继续说明。</p>'))


if __name__ == "__main__":
    OUTPUT.mkdir(parents=True, exist_ok=True)
    write_pdf()
    write_epub()
