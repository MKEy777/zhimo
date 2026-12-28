"""Section starts checked against the supplied PDF and scan-derived book.md files.

Keys are physical Markdown lines. Exact fragments guard edits to merged OCR lines.
The page comments in the source identify file pages and can differ from print folios.
"""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Heading:
    title: str
    level: int = 2
    source: str | None = None
    before: bool = False


# Where a heading straddles two OCR rows, the second row is trimmed below.
_WIESER = {
    12: Heading("译者前言", source="译 者 前 言"),
    37: Heading("目录", source="目 录"),
    361: Heading("英译本编者序"),
    533: Heading("作者序", source="作 者 序"),
    606: Heading("第一卷 价值的基本理论"),
    608: Heading("第一章 价值的根源", 3),
    639: Heading("第二章 需要的满足的价值", 3),
    659: Heading("第三章 戈申的需要饱和定律", 3),
    690: Heading("第四章 饱和的尺度", 3),
    706: Heading("第五章 边际效用", 3),
    727: Heading("第六章 需要的将来满足的价值", 3),
    761: Heading("第七章 财物的价值", 3),
    781: Heading("第八章 对单件商品的估价", 3),
    806: Heading("第九章 对整批财物的估价。边际效用定律是价值的一般定律", 3, "第九章 对整批财物的估价。边际"),
    839: Heading("第十章 价值的似乎违背常理的现象", 3),
    915: Heading("第十一章 价值的矛盾和价值的功用", 3),
    956: Heading("第二卷 交换价值和自然价值"),
    958: Heading("第一章 价格", 3),
    1019: Heading("第二章 主观意义上的交换价值", 3),
    1057: Heading("第三章 客观意义上的交换价值", 3),
    1088: Heading("第四章 交换价值的矛盾", 3),
    1117: Heading("第五章 交换价值在一般经济中的功用", 3),
    1153: Heading("第六章 自然价值", 3),
    1193: Heading("第七章 社会主义者的价值理论", 3),
    1215: Heading("第三卷 来自生产的收益的自然归属", source="第三卷 来自生产的收益的"),
    1219: Heading("第一篇 归属的一般原则", 3),
    1221: Heading("第一章 收益价值", 3),
    1241: Heading("第二章 归属的问题", 3),
    1293: Heading("第三章 社会主义者对归属问题的看法 劳动者有权利取得全部收益", 3, "第三章 社会主义者对归属问题的看法"),
    1318: Heading("第四章 早先解决归属问题的尝试", 3),
    1360: Heading("第五章 解决归属问题的原则 生产贡献", 3),
    1399: Heading("第六章 解决归属问题的原则（续） 生产贡献与合作", 3, "第六章 解决归属问题的原则(续)"),
    1422: Heading("第七章 解决归属问题的原则（续） 归属在经济上的功用", 3, "第七章 解决归属问题的原则（续）"),
    1458: Heading("第八章 解决归属问题的原则（续） 归属和边际定律", 3, "第八章 解决归属问题的原则(续)"),
    1489: Heading("第九章 归属的各个因素（一）供给", 3),
    1500: Heading("第十章 归属的各个因素（续）（二）需求和互补财物", 3, "第十章 归属的各个因素(续)"),
    1544: Heading("第十一章 归属的各个因素（续）（三）技术", 3, "第十一章 归属的各个因素(续)"),
    1564: Heading("第十二章 归属的各个因素（续）（四）对成本财物和独占财物的归属", 3, "第十二章 归属的各个因素(续)"),
    1599: Heading("第十三章 归属的各个因素（续）（五）对质量优良的生产要素的归属", 3, "第十三章 归属的各个因素(续)"),
    1623: Heading("第二篇 自然地租", 3),
    1625: Heading("第十四章 李嘉图的级差地租：第一部分", 3),
    1647: Heading("第十五章 李嘉图的级差地租：第二部分", 3),
    1667: Heading("第十六章 对李嘉图理论的批判", 3),
    1712: Heading("第三篇 资本的自然收益", 3),
    1714: Heading("第十七章 资本的生产力", 3),
    1769: Heading("第十八章 原始经济和发达经济中的资本收益的计算", 3, "第十八章 原始经济和发达经济中的"),
    1793: Heading("第十九章 总收益和净收益的归属", 3),
    1815: Heading("第四卷 土地、资本和劳动的自然价值", source="第四卷 土地、资本和"),
    1819: Heading("第一章 引论", 3),
    1839: Heading("第二章 资本的价值和资本的利息（一）贴现", 3, "第二章 资本的价值和资本的利息"),
    1893: Heading("第三章 资本的价值和资本的利息（续）（二）利率", 3, "第三章 资本的价值和资本的"),
    1922: Heading("第四章 资本的价值和资本的利息（续）（三）利率的划一计算定律", 3, "第四章 资本的价值和资本的利息(续)"),
    1953: Heading("第五章 资本的价值和资本的利息（续）（四）利率的变动", 3, "第五章 资本的价值和资本的利息(续)"),
    1974: Heading("第六章 资本的价值和资本的利息（续）（五）对固定资本的估价", 3, "第六章 资本的价值和资本的利息(续)"),
    1995: Heading("第七章 资本的价值和资本的利息（续）（六）资本化", 3, "第七章 资本的价值和资本的利息(续)"),
    2019: Heading("第八章 消费借款的利息 房租", 3),
    2046: Heading("第九章 土地的价值", 3),
    2071: Heading("第十章 劳动的价值", 3),
    2106: Heading("第十一章 生产财物的价值，关于现在利益与将来利益之间的竞争", 3, "第十一章 生产财物的价值,关于现在"),
    2140: Heading("第五卷 产品的自然成本价值"),
    2142: Heading("第一章 成本定律", 3),
    2165: Heading("第二章 成本的概念", 3),
    2196: Heading("第三章 成本定律的根据", 3),
    2222: Heading("第四章 成本定律所依以生效的条件", 3),
    2256: Heading("第五章 成本的起决定作用的数额", 3),
    2271: Heading("第六章 成本定律和价值的一般定律", 3),
    2295: Heading("第七章 所谓劳动的生产成本", 3),
    2326: Heading("第八章 各派成本理论", 3),
    2351: Heading("第九章 各派成本理论（续） 劳动作为成本的一个要素", 3, "第九章 各派成本理论(续)"),
    2411: Heading("第十章 各派成本理论（续） 资本作为成本的一个要素", 3, "第十章 各派成本理论(续) 资本"),
    2452: Heading("第十一章 各派成本理论（续） 利息作为成本的一个要素", 3, "第十一章 各派成本理论(续) 利息"),
    2489: Heading("第十二章 各派成本理论（续） 地租作为成本的一个要素", 3, "第十二章 各派成本理论(续) 地租"),
    2516: Heading("第十三章 个别经济价值在国民经济中的功用①", 3),
    2556: Heading("第六卷 国家经济中的价值"),
    2558: Heading("第一章 引论", 3),
    2587: Heading("第二章 国家经济的领域", 3),
    2634: Heading("第三章 国家的自然经济中的价值", 3),
    2683: Heading("第四章 今日国家经济中的价值", 3),
    2721: Heading("第五章 集体估价的基本定律", 3),
}

_SCHUMPETER = {
    5: Heading("中译本序言——对本书的介绍和评论"),
    124: Heading("目录", source="目 录"),
    141: Heading("英文版序言"),
    165: Heading("第一章 由一定环境所制约的经济生活的循环流转①", source="经济生活的循环流转①"),
    604: Heading("第二章 经济发展的根本现象"),
    878: Heading("第三章 信贷与资本"),
    880: Heading("信贷的性质及其作用①", 3),
    1045: Heading("资本", 3, "资 本"),
    1126: Heading("第四章 企业家利润①"),
    1360: Heading("第五章 资本的利息"),
    1362: Heading("前言", 3, "前 言"),
    1794: Heading("第六章 经济周期"),
    2136: Heading("附录 经济变动的分析*"),
    2255: Heading("译名对照表"),
}

_PIKETTY = {
    40: Heading("目录"),
    112: Heading("译者序"),
    192: Heading("中文版自序"),
    243: Heading("中文版自序（原文）", source="中文版自序(原文)"),
    306: Heading("导言"),
    665: Heading("第一部分 收入和资本", source="第一部分"),
    668: Heading("第一章 收入和产出", 3, "收入和资本第一章收人和产出"),
    1033: Heading("第二章 增长：幻觉与现实", 3, "第二章增长:幻觉与现实"),
    1834: Heading("第二部分 资本/收入比的动态变化"),
    1838: Heading("第三章 资本的变迁", 3, "第三章资本的变迁"),
    2194: Heading("第四章 从旧欧洲到新大陆", 3, "第四章从旧欧洲到新大陆"),
    2527: Heading("第五章 资本/收入比的长期变化趋势", 3, "资本/收入比的长期变化趋势"),
    3165: Heading("第六章 21世纪资本—劳动划分", 3, "21 世纪资本一劳动划分"),
    3576: Heading("第三部分 不平等的结构", source="第三部分"),
    3579: Heading("第七章 不平等与集中度：初步关联", 3, "不平等的结构第七章不平等与集中度:初步关联"),
    3922: Heading("第八章 两个世界", 3, "第八章两个世界"),
    4364: Heading("第九章 劳动收入的不平等", 3, "第九章劳动收人的不平等"),
    4762: Heading("第十章 资本所有权的不平等", 3, "第十章资本所有权的不平等"),
    5292: Heading("第十一章 劳动收入和继承财富的长期变化", 3, "劳动收人和继承财富的长期变化"),
    5797: Heading("第十二章 21世纪的全球贫富差距", 3, "21 世纪的全球贫富差距"),
    6292: Heading("第四部分 21世纪的资本监管", source="第四部分"),
    6297: Heading("第十三章 21世纪的社会国家", 3, "21 世纪的社会国家"),
    6522: Heading("第十四章 反思累进所得税", 3, "第十四章反思累进所得税"),
    6766: Heading("第十五章 全球资本税", 3, "第十五章全球资本税"),
    7001: Heading("第十六章 公共债务问题", 3, "第十六章公共债务问题"),
    7317: Heading("结论"),
    7384: Heading("致谢"),
    7399: Heading("注释"),
}

_NORTH = {
    18: Heading("出版前言"),
    30: Heading("译者的话"),
    45: Heading("前言", source="历史是至关重要的。", before=True),
    71: Heading("目录", source="目 录"),
    163: Heading("第2章 合作：理论问题", 3, "合作：理论问题"),
    218: Heading("第3章 制度理论中的行为假定", 3, "制度理论中的行为假定"),
    336: Heading("第4章 关于交换的交易费用理论", 3, "4关于交换的交易费用理论"),
    422: Heading("第5章 非正规制约", 3, "非正规制约"),
    524: Heading("第6章 正规制约", 3, "正规制约"),
    605: Heading("第7章 实施", 3, "实施"),
    659: Heading("第8章 制度与交易和转化成本", 3, "制度与交易和转化成本"),
    748: Heading("第二部分 制度变迁", source="第二部分"),
    754: Heading("第9章 组织、学习与制度变迁", 3, "组织、学习与制度变迁"),
    850: Heading("第10章 稳定性与制度变迁", 3, "稳定性与制度变迁"),
    934: Heading("第11章 制度变迁的路线", 3, "制度变迁的路线"),
    1045: Heading("第三部分 经济绩效", source="第三部分"),
    1051: Heading("第12章 制度、经济理论与经济绩效", 3, "制度、经济理论与经济绩效"),
    1170: Heading("第13章 经济史上的稳定与变迁", 3, "经济史上的稳定与变迁"),
    1302: Heading("第14章 制度分析与经济史的结合：前景与疑难", 3, "制度分析与经济史的结合：前景与疑难"),
    1401: Heading("参考文献"),
}

_POWER = {
    29: Heading("盛讚好評"),
    55: Heading("導讀 面對 AI，我們可以有選擇", source="導讀面對 AI，我們可以有選擇"),
    154: Heading("給台灣讀者的話"),
    164: Heading("序言 何謂「進步」？", source="序言何謂「進步」？"),
    238: Heading("第一章 對科技的掌控", source="對科技的掌控"),
    522: Heading("第二章 運河的願景", source="2運河的願景"),
    789: Heading("第三章 說服的力量", source="3說服的力量"),
    1086: Heading("第四章 農業哀歌", source="農業哀歌"),
    1512: Heading("第五章 中產階級的革命", source="5中產階級的革命"),
    1867: Heading("第六章 進步背後的犧牲者", source="6進步背後的犧牲者"),
    2266: Heading("第七章 充滿辯證的進步之路", source="充滿辯證的進步之路"),
    2645: Heading("第八章 數位傷害", source="8數位傷害"),
    3012: Heading("第九章 人工智慧來襲", source="9人工智慧來襲"),
    3345: Heading("第十章 民主崩潰", source="10民主崩潰"),
    3682: Heading("第十一章 讓科技重新導向", source="讓科技重新導向"),
    4020: Heading("注釋及說明"),
    4211: Heading("參考書目"),
    6128: Heading("致謝"),
    6271: Heading("圖片授權來源"),
    6283: Heading("版權頁", source="財經企管 BCB818", before=True),
    6292: Heading("目錄", source="目錄目錄"),
}

_GERMAN = {
    44: Heading("Einführung zum Nachdruck der 1. Auflage"),
    244: Heading("Inhaltsangabe", source="Inhaltsangabe."),
    259: Heading("Vorwort", source="Vorwort."),
    269: Heading("Erstes Kapitel. Der Kreislauf der Wirtschaft in seiner Bedingtheit durch gegebene Verhältnisse",
                 source="Erstes Kapitel. Der Kreislauf der Wirtschaft in seiner Bedingtheit durch gegebene Verhältnisse‘."),
    779: Heading("Zweites Kapitel. Das Grundphänomen der wirtschaftlichen Entwicklung",
                 source="103 Zweites Kapitel. Das Grundphänomen der wirtschaftlichen Entwicklung."),
    1259: Heading("Drittes Kapitel. Kredit und Kapital", source="199 Drittes Kapitel. Kredit und Kapital."),
    1654: Heading("Viertes Kapitel. Der Unternehmergewinn", source="278 Viertes Kapitel. Der Unternehmergewinn'."),
    1884: Heading("Fünftes Kapitel. Der Kapitalzins", source="324 Fünftes Kapitel. Der Kapitalzins."),
    2334: Heading("Sechstes Kapitel. Das Wesen der Wirtschaftskrisen", source="414 Sechstes Kapitel. Das Wesen der Wirtschaftskrisen'."),
    2579: Heading("Siebentes Kapitel. Das Gesamtbild der Volkswirtschaft",
                  source="468 Siebentes Kapitel. Das Gesamtbild der Volkswirtschaft."),
}

OUTLINES = {"b03": _WIESER, "b04": _SCHUMPETER, "b05": _PIKETTY,
            "b06": _NORTH, "b10": _POWER, "b12": _GERMAN}

# North's printed contents run onto the same OCR line as the first body heading.
NORTH_OPENING = (
    Heading("第一部分 制度", source="第 一 部 分制 度"),
    Heading("第1章 制度与制度变迁导论", 3, "制度与制度变迁导论"),
)

# These strings duplicate a heading above or are its continuation on the next OCR row.
HEADING_FRAGMENTS = {
    "b03": {
        808: "效用定律是价值的一般定律", 1217: "自然归属", 1295: "劳动者有权利取得全部收益",
        1401: "生产贡献与合作", 1424: "归属在经济上的功用", 1461: "归属和边际定律",
        1502: "(二)需求和互补财物", 1546: "(三)技术", 1566: "(四)对成本财物和独占财物的归属",
        1601: "(五)对质量优良的生产要素的归属", 1771: "资本收益的计算", 1817: "劳动的自然价值",
        1841: "（一）贴现", 1895: "利息（续）（二）利率", 1924: "(三)利率的划一计算定律",
        1955: "(四)利率的变动", 1976: "(五)对固定资本的估价", 1997: "(六)资本化",
        2108: "利益与将来利益之间的竞争", 2220: "第四章 成本定律所依以生效的条件",
        2353: "劳动作为成本的一个要素", 2413: "作为成本的一个要素", 2454: "作为成本的一个要素",
        2491: "作为成本的一个要素",
    },
    "b04": {153: "3"},
    "b05": {2525: "第五章", 3163: "35第六章", 5290: "第十一章", 5795: "第十二章", 6295: "21世纪的资本监管第十三章"},
    "b06": {751: "制度变迁", 1048: "经济绩效"},
}


# Starting spine item and volume name.
CAPITAL_VOLUMES = {
    1: (1, "第一卷", "资本的生产过程"),
    41: (2, "第二卷", "资本的流通过程"),
    72: (3, "第三卷", "资本主义生产的总过程"),
}
# Spine items that open a part, with the number of source rows in its heading.
CAPITAL_PARTS = {
    9: 2, 12: 2, 13: 2, 18: 2, 22: 2, 25: 2, 29: 2,
    45: 2, 51: 2, 62: 2,
    75: 2, 82: 2, 87: 2, 90: 3, 95: 2, 111: 2, 122: 2,
}

# Original chapter labels stay on the pack anchors. These are the verified EPUB entries.
ANCHOR_CHAPTERS = {
    "b02:c9:1": 14,
    "b02:c26:0": 88,
    "b02:c26:1": 88,
    "b02:c48:0": 114,
    "b08:c17:0": 23,
}
